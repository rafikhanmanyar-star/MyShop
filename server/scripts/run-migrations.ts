import { getDatabaseService } from '../services/databaseService.js';
import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Single-file schema for fresh installs; incremental history lives in migrations/archive/. */
const CONSOLIDATED_MIGRATION = '001-consolidated-schema.sql';

export async function runMigrations() {
  if (process.env.DISABLE_MIGRATIONS === 'true') {
    console.log('⏭️ Migrations disabled via DISABLE_MIGRATIONS=true');
    return;
  }

  if (process.env.MYSHOP_EDITION !== 'simple' && process.env.MYSHOP_EDITION !== 'network' && process.env.MYSHOP_EDITION !== 'standalone') {
    throw new Error('Cloud migrations require the separate reviewed cloud/migrate.cjs job');
  }
  const db = getDatabaseService();
  const dbType = db.getType();

  // Ensure schema_migrations table exists
  const nowFunc = dbType === 'sqlite' ? 'CURRENT_TIMESTAMP' : 'NOW()';
  await db.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT ${nowFunc},
      execution_time_ms INTEGER
    )
  `);

  const migrationsDir = path.resolve(__dirname, '../migrations');

  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .filter(f => !f.includes('.sqlite.sql'))
    .filter(f => !/^(089-tenant-isolation|090-platform-company)\./.test(f))
    .sort();

  /** Existing DBs that ran incremental migrations must not re-apply the consolidated schema. */
  async function shouldSkipConsolidatedForLegacyDb(): Promise<boolean> {
    const legacy = await db.query(
      'SELECT 1 FROM schema_migrations WHERE name <> $1 LIMIT 1',
      [CONSOLIDATED_MIGRATION]
    );
    if (legacy.length > 0) return true;

    if (dbType === 'sqlite') {
      const tables = await db.query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenants' LIMIT 1"
      );
      return tables.length > 0;
    }

    const tables = await db.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'tenants' LIMIT 1`
    );
    return tables.length > 0;
  }

  // Legacy standalone databases can predate atomic SQL + history writes.
  // Treat both catch-ups as one operation and stop on a partial historical record.
  const pair = ['095-bank-balance-expenses-variances.sql', '096-bank-balance-manual-journals.sql'];
  if (dbType !== 'sqlite') {
    if (pair.some(name => !files.includes(name))) throw Error('Missing financial migration');
    const [state] = await db.query(
      "SELECT count(*) FILTER (WHERE name IN ($1,$2))::int AS recorded, count(*) FILTER (WHERE name LIKE '107-%' OR name IN ('089-tenant-isolation.sql','090-platform-company.sql'))::int AS incompatible FROM schema_migrations",
      pair
    );
    if (state.incompatible || state.recorded === 1) throw Error('Manual reconciliation required: incompatible or partial migration history');
  }

  async function applyFinancialPair() {
    const controls = path.resolve(__dirname, '../cloud');
    const manifest = JSON.parse(fs.readFileSync(path.join(controls, 'manifest.json'), 'utf8'));
    const checks = JSON.parse(fs.readFileSync(path.join(controls, 'check.json'), 'utf8'));
    function verified(file: string, hash: string) {
      const sql = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      if (createHash('sha256').update(sql).digest('hex') !== hash) throw Error('Financial SQL checksum mismatch');
      return sql;
    }
    const steps = pair.map(name => verified(path.join(migrationsDir, name), manifest['../migrations/' + name]));
    const proof = verified(path.join(controls, 'financial-check.sql'), checks.sha256);
    await db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(1215,120)');
      const recorded = await tx.query('SELECT name FROM schema_migrations WHERE name IN ($1,$2)', pair);
      if (recorded.length === 2) return;
      if (recorded.length) throw Error('Manual reconciliation required: partial financial history');
      await tx.execute(proof);
      for (const sql of steps) await tx.execute(sql);
      const bad = await tx.query(`SELECT p.tenant_id,p.id FROM balance_proof p
        LEFT JOIN shop_bank_accounts b USING(tenant_id,id)
        WHERE b.balance IS DISTINCT FROM p.expected`);
      if (bad.length) throw Error('Manual reconciliation required for bank accounts ' + JSON.stringify(bad));
      await tx.execute('INSERT INTO schema_migrations(name) VALUES ($1),($2)', pair);
    });
  }

  for (const file of files) {
    if (dbType !== 'sqlite' && pair.includes(file)) {
      if (file === pair[0]) await applyFinancialPair();
      continue;
    }
    let migrationFile = file;
    if (dbType === 'sqlite') {
      const sqliteSpecific = file.replace('.sql', '.sqlite.sql');
      if (fs.existsSync(path.join(migrationsDir, sqliteSpecific))) {
        migrationFile = sqliteSpecific;
      }
    } else {
      // If we are on Postgres, skip any file that is explicitly for sqlite
      if (file.includes('.sqlite.sql')) {
        continue;
      }
    }

    const rows = await db.query('SELECT name FROM schema_migrations WHERE name = $1', [file]);
    if (rows.length > 0) {
      console.log(`⏭️ Already applied: ${file}`);
      continue;
    }

    if (file === CONSOLIDATED_MIGRATION && (await shouldSkipConsolidatedForLegacyDb())) {
      console.log(`⏭️ Skipping consolidated schema (legacy database detected)`);
      await db.execute(
        'INSERT INTO schema_migrations (name, execution_time_ms) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
        [file, 0]
      );
      continue;
    }

    console.log(`🔄 Applying migration: ${migrationFile}`);
    const startTime = Date.now();
    let sql = fs.readFileSync(path.join(migrationsDir, migrationFile), 'utf-8');

    if (dbType === 'sqlite' && migrationFile === file) {
      // Basic cleaning for SQLite if no specific file found
      sql = sql
        .replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/gi, '')
        // Simpler UUID default for SQLite or just remove it and let indices work
        .replace(/DEFAULT uuid_generate_v4\(\)/gi, '')
        .replace(/uuid_generate_v4\(\)/gi, 'lower(hex(randomblob(16)))')
        .replace(/JSONB/gi, 'TEXT')
        .replace(/TIMESTAMP NOT NULL DEFAULT NOW\(\)/gi, 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP')
        .replace(/TIMESTAMP DEFAULT NOW\(\)/gi, 'DATETIME DEFAULT CURRENT_TIMESTAMP')
        .replace(/SERIAL/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace(/DECIMAL\(\d+,\s*\d+\)/gi, 'NUMERIC')
        .replace(/ON DELETE SET NULL/gi, '') // SQLite has some limits on this sometimes depending on schema
        .replace(/ILIKE/gi, 'LIKE');

      // Remove RLS blocks
      sql = sql.replace(/ALTER TABLE .* ENABLE ROW LEVEL SECURITY;/gi, '');
      sql = sql.replace(/DROP POLICY IF EXISTS .* ON .*;/gi, '');
      sql = sql.replace(/CREATE POLICY .* ON .* FOR ALL USING .* WITH CHECK .*; /gi, '');
      sql = sql.replace(/DO \$\$[\s\S]*?END \$\$;/gi, '');
      sql = sql.replace(/CREATE OR REPLACE FUNCTION .*? END; \$\$ LANGUAGE sql STABLE;/gis, '');

      // SQLite doesn't support multiple columns in UNIQUE sometimes if they are TEXT? No, it does.
      // But it doesn't like some PG indices.
      sql = sql.replace(/CREATE INDEX IF NOT EXISTS .* ON .*\(\);\s*/gi, '');
    }

    try {
      if (dbType === 'sqlite') {
        // Step-by-step execution for SQLite to avoid issues with complex scripts
        const statements = sql.split(';').map(s => s.trim()).filter(s => s.length > 0);
        for (const stmt of statements) {
          try {
            await db.execute(stmt);
          } catch (e: any) {
            console.warn(`  ⚠️  Statement failed, skipping: ${stmt.substring(0, 50)}... ${e.message}`);
          }
        }
      } else {
        await db.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(1215,120)');
          if ((await tx.query('SELECT name FROM schema_migrations WHERE name=$1', [file])).length) return;
          await tx.execute(sql);
          await tx.execute('INSERT INTO schema_migrations(name,execution_time_ms) VALUES ($1,$2)', [file,Date.now()-startTime]);
        });
        continue;
      }

      const executionTime = Date.now() - startTime;
      await db.execute(
        'INSERT INTO schema_migrations (name, execution_time_ms) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
        [file, executionTime]
      );
      console.log(`✅ Applied: ${file} (${executionTime}ms)`);
    } catch (error: any) {
      console.error(`❌ Migration failed: ${migrationFile}`, error);
      throw error;
    }
  }

  console.log('✅ All migrations complete');
}

// Only run directly when this script is the entry point (e.g. `tsx scripts/run-migrations.ts`).
// When imported by index.ts, the top-level call must NOT fire — otherwise two concurrent
// runMigrations() calls race and the second INSERT hits the schema_migrations unique constraint.
const isDirectRun = process.argv[1]?.replace(/\\/g, '/').includes('run-migrations');
if (isDirectRun) {
  runMigrations().catch(err => {
    console.error('Fatal migration error:', err);
    process.exit(1);
  });
}
