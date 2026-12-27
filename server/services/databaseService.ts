import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient } from 'pg';
import Database from 'better-sqlite3';
import { getCurrentTenantId } from './tenantContext.js';
import { claimInTransaction } from './idempotency.js';
import { readEdition } from '../config/edition.js';
import { getStorageTimezone, installTimestampParser, nodeZoneDiffersFromStorage, setStorageTimezone, storageTimezoneKnown, storageWallClock } from '../utils/storageTime.js';
import { applyProcessTimezonePolicy } from '../utils/timezonePolicy.js';

installTimestampParser();

/**
 * Date parameters are written as wall clock in the storage zone. node-pg would write the Node process's own
 * clock, which a `timestamp without time zone` column keeps without its offset; that is only right when the
 * two zones agree. Against `timestamptz` the text is read in the session zone, pinned to the same zone.
 */
function pgParams(params?: any[]): any[] | undefined {
  if (!params || !storageTimezoneKnown()) return params;
  let out: any[] | undefined;
  for (let i = 0; i < params.length; i++) {
    const v = params[i];
    if (v instanceof Date && Number.isFinite(v.getTime())) {
      out ??= params.slice();
      out[i] = storageWallClock(v);
    }
  }
  return out ?? params;
}

const PIN_STORAGE_ZONE_SQL = `DO $$ BEGIN
  IF to_regclass('public.db_conventions') IS NOT NULL THEN
    PERFORM set_config('TimeZone', COALESCE((SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'), current_setting('TimeZone')), false);
  END IF;
END $$`;

/**
 * Cloud: SSL in production/staging or for Render hosts (unchanged behaviour).
 * Offline editions talk to the bundled PostgreSQL on this PC / LAN, which has no SSL — the Electron
 * shell still runs the API with NODE_ENV=production, so the NODE_ENV rule must not apply there.
 */
export function shouldUsePgSsl(connectionString: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (readEdition(env) !== 'cloud') return false;
  return env.NODE_ENV === 'production' ||
    env.NODE_ENV === 'staging' ||
    connectionString.includes('.render.com');
}

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
}

export interface IDatabaseService {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
  execute(text: string, params?: any[]): Promise<void>;
  transaction<T>(callback: (client: any) => Promise<T>): Promise<T>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
  getType(): 'postgres' | 'sqlite';
}

export class DatabaseService implements IDatabaseService {
  private pgPool: Pool | null = null;
  // Detached post-commit execute calls can still be queued for a pool slot.
  // pg.Pool.end only waits for clients already checked out.
  private readonly executions = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private sqliteDb: any | null = null;
  private type: 'postgres' | 'sqlite' = 'postgres';
  private connectionString: string;

  constructor(connectionString: string) {
    this.connectionString = connectionString;

    if (!connectionString) {
      console.error('❌ DATABASE_URL is not set!');
      return;
    }

    if (connectionString.startsWith('sqlite://')) {
      this.type = 'sqlite';
      const dbPath = connectionString.replace('sqlite://', '');
      console.log(`🔗 Connecting to SQLite database at ${dbPath}...`);
      this.sqliteDb = new Database(dbPath);
      this.sqliteDb.pragma('journal_mode = WAL');
      this.sqliteDb.pragma('foreign_keys = ON');
    } else {
      this.type = 'postgres';
      const shouldUseSSL = shouldUsePgSsl(connectionString);

      console.log(`🔗 Connecting to PostgreSQL database (SSL: ${shouldUseSSL ? 'enabled' : 'disabled'})...`);

      this.pgPool = new Pool({
        connectionString,
        ssl: shouldUseSSL ? { rejectUnauthorized: true } : false,
        max: 20,
        min: 2,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      });

      this.pgPool.on('error', (err: any) => {
        console.error('❌ Unexpected database pool error:', err.message);
      });
      // Pin every session to the zone this database stores `timestamp without time zone` in (migration 093), so
      // NOW() keeps writing the same convention and casts read it the same way, whatever the server default
      // becomes later. Queued before any query the caller runs on this client; a no-op before 093.
      this.pgPool.on('connect', (client: any) => {
        client.query(PIN_STORAGE_ZONE_SQL).catch(() => { });
      });
    }
  }

  getType() { return this.type; }

  /** Reads the recorded storage zone (utils/storageTime.ts); falls back to the session's zone before 093. */
  async loadStorageTimezone(): Promise<string> {
    if (this.type === 'sqlite') {
      setStorageTimezone('UTC');
      return 'UTC';
    }
    const rows = await this.query<{ tz: string; recorded: boolean }>(
      `SELECT COALESCE(
         (SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone' AND to_regclass('public.db_conventions') IS NOT NULL),
         current_setting('TimeZone')) AS tz,
         EXISTS (SELECT 1 FROM db_conventions WHERE name = 'timestamp_storage_timezone' AND to_regclass('public.db_conventions') IS NOT NULL) AS recorded`
    ).catch(() => this.query<{ tz: string; recorded: boolean }>(`SELECT current_setting('TimeZone') AS tz, FALSE AS recorded`));
    setStorageTimezone(rows[0]?.tz, rows[0]?.recorded ? 'recorded' : 'session');
    // The offline editions run the process in the database's zone, never the operating system's (utils/timezonePolicy.ts).
    const pin = applyProcessTimezonePolicy();
    if (pin?.applied) console.log(`🕒 Process time zone set to the database's storage zone: ${pin.before} → ${pin.after}`);
    if (pin && !pin.pinned) console.warn(`⚠️ The process time zone could not be pinned: ${pin.reason}`);
    if (nodeZoneDiffersFromStorage()) {
      console.warn(`⚠️ This process runs in another time zone than the database stores (${getStorageTimezone()}); stored times are read in the database's zone.`);
    }
    return getStorageTimezone();
  }

  private convertParamsForSqlite(params: any[]): any {
    const obj: any = {};
    params.forEach((p, i) => {
      let val = p;
      if (typeof p === 'boolean') val = p ? 1 : 0;
      if (p instanceof Date) val = p.toISOString();
      obj[`p${i + 1}`] = val;
    });
    return obj;
  }

  // Keep all catalogue pages, including dependent lookups, on the same tenant and MVCC snapshot.
  private readonly reportReader = new AsyncLocalStorage<{client:PoolClient;tenant:string}>();

  async reportSnapshot<T>(tenant:string, read:()=>Promise<T>):Promise<T>{
    if (this.type !== 'postgres') return read();
    if (!tenant || (getCurrentTenantId() && getCurrentTenantId() !== tenant)) throw Error('Report scope changed');
    const client=await this.pgPool!.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SELECT set_config('app.current_tenant_id',$1,true)",[tenant]);
      await client.query("SET LOCAL statement_timeout='15s'");
      const value=await this.reportReader.run({client,tenant},read);
      await client.query('COMMIT');
      return value;
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>{});
      throw error;
    } finally { client.release() }
  }

  async query<T = any>(text: string, params?: any[]): Promise<T[]> {
    const tenantId = getCurrentTenantId();
    const reader=this.reportReader.getStore();
    if(reader){
      if(tenantId && reader.tenant!==tenantId)throw Error('Report scope changed');
      return (await reader.client.query(text,pgParams(params))).rows;
    }

    if (this.type === 'sqlite') {
      const sql = this.convertPgToSqlite(text);
      const stmt = this.sqliteDb.prepare(sql);
      const safeParams = this.convertParamsForSqlite(params || []);
      try {
        return stmt.all(safeParams) as T[];
      } catch (err: any) {
        if (err.message.includes('This statement does not return data')) {
          stmt.run(safeParams);
          return [];
        }
        throw err;
      }
    } else {
      const client = await this.pgPool!.connect();
      try {
        if (tenantId) {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
          const result = await client.query(text, pgParams(params));
          await client.query('COMMIT');
          return result.rows;
        } else {
          const result = await client.query(text, pgParams(params));
          return result.rows;
        }
      } catch (err) {
        if (tenantId) await client.query('ROLLBACK').catch(() => { });
        throw err;
      } finally {
        client.release();
      }
    }
  }

  async execute(text: string, params?: any[]): Promise<void> {
    if (this.type === 'sqlite') {
      const sql = this.convertPgToSqlite(text);
      const safeParams = this.convertParamsForSqlite(params || []);
      this.sqliteDb.prepare(sql).run(safeParams);
    } else {
      if (this.closing) throw new Error('Database is closing');
      const pending = this.query(text, params);
      this.executions.add(pending);
      try {
        await pending;
      } finally {
        this.executions.delete(pending);
      }
    }
  }

  async transaction<T>(callback: (client: any) => Promise<T>): Promise<T> {
    if (this.type === 'sqlite') {
      const wrapper = {
        query: async (sql: string, params?: any[]) => {
          const converted = this.convertPgToSqlite(sql);
          const stmt = this.sqliteDb.prepare(converted);
          const safeParams = this.convertParamsForSqlite(params || []);
          try {
            return stmt.all(safeParams);
          } catch (err: any) {
            if (err.message.includes('This statement does not return data')) {
              stmt.run(safeParams);
              return [];
            }
            throw err;
          }
        },
        execute: async (sql: string, params?: any[]) => {
          const converted = this.convertPgToSqlite(sql);
          const safeParams = this.convertParamsForSqlite(params || []);
          this.sqliteDb.prepare(converted).run(safeParams);
        }
      };

      this.sqliteDb.prepare('BEGIN').run();
      try {
        const result = await callback(wrapper);
        this.sqliteDb.prepare('COMMIT').run();
        return result;
      } catch (err) {
        this.sqliteDb.prepare('ROLLBACK').run();
        throw err;
      }
    } else {
      const client = await this.pgPool!.connect();
      try {
        await client.query('BEGIN');
        const tenantId = getCurrentTenantId();
        if (tenantId) {
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
        }

        const wrapper = {
          query: async (sql: string, params?: any[]) => {
            const res = await client.query(sql, pgParams(params));
            return res.rows;
          },
          execute: async (sql: string, params?: any[]) => {
            await client.query(sql, pgParams(params));
          }
        };

        const result = await callback(wrapper);
        // Idempotent save (Idempotency-Key): the key is recorded in this same transaction, so it exists exactly when the record does.
        await claimInTransaction(wrapper);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      if (this.type === 'sqlite') {
        this.sqliteDb.prepare('SELECT 1').get();
        return true;
      } else {
        await this.pgPool!.query('SELECT 1');
        return true;
      }
    } catch (error) {
      console.error('❌ Database health check failed:', error);
      return false;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.drainAndClose();
  }

  private async drainAndClose(): Promise<void> {
    await Promise.allSettled(this.executions);
    if (this.sqliteDb) {
      this.sqliteDb.close();
      this.sqliteDb = null;
    }
    if (this.pgPool) {
      await this.pgPool.end();
      this.pgPool = null;
    }
  }

  private convertPgToSqlite(sql: string): string {
    // Basic conversion from $1, $2 to @p1, @p2 for SQLite named parameters
    return sql.replace(/\$(\d+)/g, '@p$1')
      .replace(/NOW\(\)/gi, "datetime('now')")
      .replace(/SERIAL/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
      .replace(/\s+FOR UPDATE\b/gi, '');
  }

  // Helper for PG specific features if needed
  getPool(): Pool | null {
    return this.pgPool;
  }
}

let dbServiceInstance: DatabaseService | null = null;

export function getDatabaseService(): DatabaseService {
  if (!dbServiceInstance) {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL environment variable is not set');
    }
    dbServiceInstance = new DatabaseService(process.env.DATABASE_URL);
  }
  return dbServiceInstance;
}

let storageZoneLoad: Promise<string> | null = null;

/**
 * The storage zone of the current database, loaded once (readers that build date bounds await it). Reset with the
 * singleton, and after migrations (093 may have just recorded it).
 */
export function ensureStorageTimezone(): Promise<string> {
  if (!storageZoneLoad) {
    storageZoneLoad = getDatabaseService().loadStorageTimezone().catch((e) => {
      storageZoneLoad = null;
      throw e;
    });
  }
  return storageZoneLoad;
}

export function resetStorageTimezone(): void {
  storageZoneLoad = null;
}

/** Close the database and clear the singleton. Used before restore so the next request gets a fresh connection. */
export async function closeAndResetDatabase(): Promise<void> {
  if (dbServiceInstance) {
    await dbServiceInstance.close();
    dbServiceInstance = null;
  }
  storageZoneLoad = null;
}
