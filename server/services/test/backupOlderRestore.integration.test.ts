/**
 * Review E-1 / E-4 / E-6 (uat.27): restoring a backup made by an older MyShop, on real PostgreSQL in an own database.
 * - a restore that cannot finish changes nothing (one transaction);
 * - when the restored data cannot be updated to this version, the pre-restore safety backup is put back and the owner
 *   is told so (never a half-updated shop);
 * - a restore that works leaves the backup's data, and no plain-SQL copy of the shop is left in the backup folder.
 * An "older" backup is a dump of this test database whose sidecar records schema 113 (as 1.2.15 writes it).
 */
import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `uat27_older_restore_${Date.now()}`;

describe.skipIf(!url)('restore of a backup from an older MyShop (real PostgreSQL)', () => {
  let admin: pg.Client;
  let backupDir = '';
  let svc: typeof import('../backupService.js');
  const saved = { ...process.env };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };
  const fingerprint = async () => {
    const out: Record<string, string> = {};
    for (const t of ['tenants', 'users', 'accounts', 'shop_bank_accounts', 'shop_products', 'schema_migrations']) {
      const cols = t === 'schema_migrations' ? 'name' : 'x::text';
      out[t] = (await q(`SELECT count(*) || ':' || coalesce(md5(string_agg(${cols}, '|' ORDER BY ${cols})), '') AS f FROM ${t} x`))[0].f;
    }
    return out;
  };
  /** Make a backup of the current state and mark it as written by an older MyShop (schema 113). */
  const olderBackup = async () => {
    const b = await svc.getBackupService().createBackup('manual');
    const side = path.join(backupDir, b.filename + '.json');
    const sc = JSON.parse(fs.readFileSync(side, 'utf8'));
    fs.writeFileSync(side, JSON.stringify({ ...sc, schemaVersion: 113, appVersion: '1.2.15-test' }, null, 2));
    return b.filename;
  };
  const shopName = async () => (await q(`SELECT company_name FROM tenants`))[0].company_name;
  const plainCopies = () => fs.readdirSync(backupDir).filter((f) => f.endsWith('.sql'));

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uat27-older-'));
    Object.assign(process.env, { DATABASE_URL: u.toString(), MYSHOP_EDITION: 'simple', BACKUP_DIR: backupDir, MYSHOP_APP_VERSION: '1.2.16-test', JWT_SECRET: process.env.JWT_SECRET || 'uat31-test-secret-not-real' }); // the owner signs in below
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    svc = await import('../backupService.js');
    const { getSetupService } = await import('../setupService.js');
    await getSetupService().initialize({ shop: { name: 'Older Restore Shop' }, admin: { name: 'Owner', username: 'owner', password: 'owner-pass-123' } });
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    for (let i = 0; i < 5; i++) await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, $2, $3, 100, 60)`, [tenant, `Item ${i}`, `SKU-${i}`]);
  }, 180_000);

  afterAll(async () => {
    const { getDatabaseService } = await import('../databaseService.js');
    await (getDatabaseService() as any).close?.().catch?.(() => {});
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    fs.rmSync(backupDir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }, 60_000);

  it('a working older-backup restore brings back the backup\'s data and leaves no plain-SQL copy behind', async () => {
    await q(`UPDATE tenants SET company_name = 'State in the backup'`);
    const file = await olderBackup();
    await q(`UPDATE tenants SET company_name = 'State before the restore'`);
    await q(`DELETE FROM shop_products WHERE sku = 'SKU-4'`);
    const r = await svc.getBackupService().restoreBackup(file);
    expect(r.preRestore).toBeTruthy();
    expect(await shopName()).toBe('State in the backup');
    expect((await q(`SELECT count(*)::int n FROM shop_products`))[0].n).toBe(5);
    expect(plainCopies()).toEqual([]);
  }, 180_000);

  it('a restore that cannot finish changes nothing', async () => {
    await q(`UPDATE tenants SET company_name = 'State in the second backup'`);
    const file = await olderBackup();
    await q(`UPDATE tenants SET company_name = 'Untouched state'`);
    // An object outside the shop's tables that depends on users: the backup's clean restore cannot drop users_pkey.
    await q(`CREATE SCHEMA uat27_ext`);
    await q(`CREATE TABLE uat27_ext.pin (user_id text REFERENCES public.users(id))`);
    const before = await fingerprint();
    await expect(svc.getBackupService().restoreBackup(file)).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    expect(await fingerprint()).toEqual(before);
    expect(await shopName()).toBe('Untouched state');
    expect(plainCopies()).toEqual([]);
    await q(`DROP SCHEMA uat27_ext CASCADE`);
  }, 180_000);

  it('a backup file that breaks off partway is refused before anything changes, in plain words', async () => {
    // Review F-1, as run in uat.29: pg_restore cannot even read the table of contents of a cut file, so the restore is refused
    // before anything starts (a cut-off during writing is the interrupted-restore tests below).
    await q(`UPDATE tenants SET company_name = 'State in the cut backup'`);
    const file = await olderBackup();
    const full = path.join(backupDir, file);
    const bytes = fs.readFileSync(full);
    fs.writeFileSync(full, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const side = full + '.json';
    const sc = JSON.parse(fs.readFileSync(side, 'utf8'));
    fs.writeFileSync(side, JSON.stringify({ ...sc, sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') }, null, 2));
    await q(`UPDATE tenants SET company_name = 'Untouched by the cut backup'`);
    const before = await fingerprint();
    const err: any = await svc.getBackupService().restoreBackup(file).then(() => null, (e) => e);
    expect(err?.code).toBe('DAMAGED');
    expect(err.message).toMatch(/incomplete or damaged.*Nothing was changed/);
    expect(err.message).not.toMatch(/pg_restore|ERROR:|error:|Hybrid/);
    expect(await fingerprint()).toEqual(before);
    expect(await shopName()).toBe('Untouched by the cut backup');
    expect(plainCopies()).toEqual([]);
  }, 180_000);

  /**
   * uat.29 R-1: a restore that is cut off while pg_restore (or psql, for an older backup) is writing. Another session holds a
   * lock on the products table, so the restore is caught waiting mid-way; its database connection is then ended, as when the
   * PC loses power or the process is killed. Disposable database only.
   */
  const interrupted = async (file: string) => {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE shop_products IN ACCESS SHARE MODE');
    const job = svc.getBackupService().restoreBackup(file).then(() => null, (e: any) => e);
    let ended = 0;
    try {
      for (let i = 0; i < 600 && !ended; i++) {
        const r = await admin.query(
          `SELECT pg_terminate_backend(pid) AS t FROM pg_stat_activity
            WHERE datname = $1 AND application_name IN ('pg_restore', 'psql') AND wait_event_type = 'Lock'`, [dbName]);
        ended = r.rows.filter((x: any) => x.t).length;
        if (!ended) await new Promise((res) => setTimeout(res, 100));
      }
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    return { err: await job, ended };
  };

  it('uat.29 R-1: a restore interrupted while pg_restore is writing changes nothing and says so in plain words', async () => {
    await q(`UPDATE tenants SET company_name = 'State in the interrupted backup'`);
    const file = (await svc.getBackupService().createBackup('manual')).filename;
    await q(`UPDATE tenants SET company_name = 'Untouched by the interruption'`);
    const before = await fingerprint();
    const { err, ended } = await interrupted(file);
    expect(ended).toBeGreaterThan(0);
    expect(err?.code).toBe('RESTORE_FAILED');
    expect(err.message).toMatch(/nothing was changed/);
    expect(err.message).not.toMatch(/pg_restore|terminat|ERROR:|FATAL/);
    expect(await fingerprint()).toEqual(before);
    expect(await shopName()).toBe('Untouched by the interruption');
    expect(svc.restoreIncomplete()).toBeNull();
    expect(plainCopies()).toEqual([]);
  }, 180_000);

  it('uat.29 R-1: an older-backup restore interrupted while psql is writing changes nothing', async () => {
    await q(`UPDATE tenants SET company_name = 'State in the interrupted older backup'`);
    const file = await olderBackup();
    await q(`UPDATE tenants SET company_name = 'Untouched by the older interruption'`);
    const before = await fingerprint();
    const { err, ended } = await interrupted(file);
    expect(ended).toBeGreaterThan(0);
    expect(err?.code).toBe('RESTORE_FAILED');
    expect(await fingerprint()).toEqual(before);
    expect(await shopName()).toBe('Untouched by the older interruption');
    expect(plainCopies()).toEqual([]);
  }, 180_000);

  it('when the restored data cannot be updated to this version, the safety backup is put back and the owner is told', async () => {
    // The backup holds data that the update (migration 117) cannot accept: no cash account, and a rule refusing the
    // standard one that 117 adds. 117 is recorded as not yet applied, as in a 1.2.15 backup.
    const cash = await q(`SELECT * FROM shop_bank_accounts WHERE account_type = 'Cash'`);
    expect(cash.length).toBe(1);
    const migration = (await q(`SELECT * FROM schema_migrations WHERE name = '117-standard-posting-defaults.sql'`))[0];
    await q(`UPDATE tenants SET company_name = 'Backup that cannot be updated'`);
    await q(`DELETE FROM shop_bank_accounts WHERE account_type = 'Cash'`);
    await q(`ALTER TABLE shop_bank_accounts ADD CONSTRAINT uat27_refuse_standard_cash CHECK (name <> 'Main Cash Account')`);
    await q(`DELETE FROM schema_migrations WHERE name = '117-standard-posting-defaults.sql'`);
    const file = await olderBackup();
    // back to the shop as the owner has it
    await q(`ALTER TABLE shop_bank_accounts DROP CONSTRAINT uat27_refuse_standard_cash`);
    const cols = Object.keys(cash[0]);
    await q(`INSERT INTO shop_bank_accounts (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')})`, cols.map((c) => cash[0][c]));
    await q(`INSERT INTO schema_migrations (name, applied_at, execution_time_ms) VALUES ($1, $2, $3)`, [migration.name, migration.applied_at, migration.execution_time_ms]);
    await q(`UPDATE tenants SET company_name = 'The shop as it was'`);
    const before = await fingerprint();

    const err: any = await svc.getBackupService().restoreBackup(file).then(() => null, (e) => e);
    expect(err?.code).toBe('RESTORE_UNDONE');
    expect(err.message).toMatch(/put back the data from before the restore \(safety backup myshop_.*_pre-restore\.dump\)/);
    expect(err.message).toMatch(/restore this backup in MyShop 1\.2\.15-test/);
    // uat.28 retest: plain words only; the migration's own error text stays in the log
    expect(err.message).not.toMatch(/violates|constraint|uat27_refuse_standard_cash/);
    expect(await fingerprint()).toEqual(before);
    expect(await shopName()).toBe('The shop as it was');
    expect((await q(`SELECT count(*)::int n FROM pg_constraint WHERE conname = 'uat27_refuse_standard_cash'`))[0].n).toBe(0);
    expect(plainCopies()).toEqual([]);
    expect(svc.restoreIncomplete()).toBeNull(); // undone is not incomplete: the shop is as it was
  }, 240_000);

  it('uat.29 R-1: when putting the safety backup back also fails, the shop refuses changes until a restore completes', async () => {
    // a good backup of this version, kept for the recovery at the end
    await q(`UPDATE tenants SET company_name = 'Recovery point'`);
    const recovery = (await svc.getBackupService().createBackup('manual')).filename;
    // the same un-updatable older backup as above
    const cash = await q(`SELECT * FROM shop_bank_accounts WHERE account_type = 'Cash'`);
    const migration = (await q(`SELECT * FROM schema_migrations WHERE name = '117-standard-posting-defaults.sql'`))[0];
    await q(`DELETE FROM shop_bank_accounts WHERE account_type = 'Cash'`);
    await q(`ALTER TABLE shop_bank_accounts ADD CONSTRAINT uat27_refuse_standard_cash CHECK (name <> 'Main Cash Account')`);
    await q(`DELETE FROM schema_migrations WHERE name = '117-standard-posting-defaults.sql'`);
    const file = await olderBackup();
    await q(`ALTER TABLE shop_bank_accounts DROP CONSTRAINT uat27_refuse_standard_cash`);
    const cols = Object.keys(cash[0]);
    await q(`INSERT INTO shop_bank_accounts (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')})`, cols.map((c) => cash[0][c]));
    await q(`INSERT INTO schema_migrations (name, applied_at, execution_time_ms) VALUES ($1, $2, $3)`, [migration.name, migration.applied_at, migration.execution_time_ms]);
    // the safety backup is cut short on disk just before it is put back, so putting it back fails too (disposable data only)
    const bs: any = svc.getBackupService();
    const replace = bs.replaceFromDump;
    bs.replaceFromDump = async function (f: string, local: string | null) {
      if (/_pre-restore\.dump$/.test(f)) { const b = fs.readFileSync(f); fs.writeFileSync(f, b.subarray(0, Math.floor(b.length * 0.5))); }
      return replace.call(this, f, local);
    };
    let err: any;
    try { err = await bs.restoreBackup(file).then(() => null, (e: any) => e); } finally { bs.replaceFromDump = replace; }
    expect(err?.code).toBe('RESTORE_INCOMPLETE');
    expect(err.message).toMatch(/Do not use the shop/);
    expect(err.message).not.toMatch(/violates|constraint|pg_restore|ERROR:/);
    const inc = svc.restoreIncomplete();
    expect(inc?.safetyBackup).toMatch(/_pre-restore\.dump$/);
    // the lock: a change is refused in plain words, reading, signing in and restoring still pass
    const answer = (method: string, p: string) => {
      let status = 0; let body: any = null; let passed = false;
      svc.restoreIncompleteGuard({ method, path: p }, { status(n: number) { status = n; return this; }, json(b: any) { body = b; } }, () => { passed = true; });
      return { status, body, passed };
    };
    const sale = answer('POST', '/shop/sales');
    expect(sale).toMatchObject({ status: 423, passed: false, body: { code: 'RESTORE_INCOMPLETE' } });
    expect(sale.body.error).toContain(inc!.safetyBackup);
    expect(answer('GET', '/shop/products').passed).toBe(true);
    expect(answer('POST', '/auth/login').passed).toBe(true);
    expect(answer('POST', '/shop/data/backups/restore').passed).toBe(true);
    expect(answer('POST', '/shop/data/full-backup/restore').passed).toBe(true);
    expect(answer('POST', '/shop/data/import/portable')).toMatchObject({ status: 423 });
    // uat.31 R-6: a restart now starts locked: the update is not run on the half-restored data and nothing throws; the owner of
    // the restored data can still sign in, and the backups list loads
    const { prepareDatabase } = await import('../startupGate.js');
    const { runMigrations: migrate } = await import('../../scripts/run-migrations.js');
    const applied = async () => (await q(`SELECT count(*)::int n FROM schema_migrations`))[0].n;
    const n0 = await applied();
    let ran = false;
    const started = await prepareDatabase({ runMigrations: async () => { ran = true; await migrate(); }, afterMigrations: async () => { throw new Error('half-restored data'); }, log: () => undefined });
    expect(started).toEqual({ locked: true });
    expect(ran).toBe(false);
    expect(await applied()).toBe(n0);
    const { getAuthService } = await import('../offlineAuthService.js');
    const login: any = await getAuthService().login({ username: 'owner', password: 'owner-pass-123', posClient: false, device: null, lan: false } as any);
    expect(login?.token).toBeTruthy();
    expect((await bs.listBackups()).some((b: any) => b.filename === recovery)).toBe(true);
    // recovery: a restore that completes lifts the lock, and the shop holds the recovery point
    await bs.restoreBackup(recovery);
    expect(svc.restoreIncomplete()).toBeNull();
    expect(answer('POST', '/shop/sales').passed).toBe(true);
    expect(await shopName()).toBe('Recovery point');
    expect((await q(`SELECT count(*)::int n FROM shop_bank_accounts WHERE account_type = 'Cash'`))[0].n).toBe(1);
    expect(plainCopies()).toEqual([]);
  }, 300_000);

  it('uat.31 R-6: a restore marks itself in progress before changing anything (a crash restarts locked, with a way out); without that mark it does not start; a normal start still stops on a failed update', async () => {
    const bs: any = svc.getBackupService();
    const { prepareDatabase } = await import('../startupGate.js');
    // a normal start (no lock) still stops on a failed update
    expect(svc.restoreIncomplete()).toBeNull();
    await expect(prepareDatabase({ runMigrations: async () => { throw new Error('update failed'); }, afterMigrations: async () => undefined })).rejects.toThrow('update failed');
    // an interrupted restore (the in-progress mark left behind) starts locked, and says how to get out
    const good = (await bs.createBackup('manual')).filename;
    expect(svc.markRestoreInProgress(good)).toBe(true);
    expect(await prepareDatabase({ runMigrations: async () => { throw new Error('must not run'); }, afterMigrations: async () => undefined, log: () => undefined })).toEqual({ locked: true });
    let body: any = null;
    svc.restoreIncompleteGuard({ method: 'POST', path: '/shop/sales' }, { status() { return this; }, json(b: any) { body = b; } }, () => undefined);
    expect(body.error).toMatch(/interrupted.*any good backup.*clears this/);
    // the way out: restoring a good backup clears it
    await bs.restoreBackup(good);
    expect(svc.restoreIncomplete()).toBeNull();
    // QA's case: the PC stops after the restored data is committed, while the update is running (no lock written by the
    // failure handling). The in-progress mark is already on disk at that moment, so the restart comes up locked and asks for
    // the safety backup, instead of exiting or silently finishing the update without the pictures.
    const older = await olderBackup();
    const replace = bs.replaceFromDump;
    let seen: any = 'not reached';
    bs.replaceFromDump = async function (f: string, local: string | null) {
      const r = await replace.call(this, f, local); // the restored data is committed here
      seen = svc.restoreIncomplete();
      throw new Error('simulated power cut during the update');
    };
    try { await expect(bs.restoreBackup(older)).rejects.toThrow('simulated power cut'); } finally { bs.replaceFromDump = replace; }
    expect(seen).toMatchObject({ inProgress: true });
    expect(seen.safetyBackup).toMatch(/_pre-restore\.dump$/);
    expect(svc.restoreIncomplete()).toMatchObject({ inProgress: true, safetyBackup: seen.safetyBackup });
    let migrated = false;
    expect(await prepareDatabase({ runMigrations: async () => { migrated = true; }, afterMigrations: async () => undefined, log: () => undefined })).toEqual({ locked: true });
    expect(migrated).toBe(false);
    await bs.restoreBackup(seen.safetyBackup); // the way out named in the warning
    expect(svc.restoreIncomplete()).toBeNull();
    // review M-1 / M-2: recovery attempts from a locked shop keep naming the first (good) safety backup, and more than ten
    // of them never prune it; it still restores and lifts the lock
    const attempt = async () => {
      const r2 = bs.replaceFromDump;
      bs.replaceFromDump = async function () { throw new Error('simulated stop before the data is replaced'); };
      try { await expect(bs.restoreBackup(older)).rejects.toThrow('simulated stop'); } finally { bs.replaceFromDump = r2; }
    };
    await attempt();
    const named = svc.restoreIncomplete()!.safetyBackup;
    expect(named).toMatch(/_pre-restore\.dump$/);
    for (let i = 0; i < 11; i++) await attempt();
    expect(svc.restoreIncomplete()!.safetyBackup).toBe(named);
    const files = fs.readdirSync(backupDir);
    expect(files).toContain(named);
    expect(files.filter((x) => x.endsWith('_pre-restore.dump')).length).toBeGreaterThan(10); // nothing pruned while locked
    await bs.restoreBackup(named);
    expect(svc.restoreIncomplete()).toBeNull();
    // if the mark cannot be written, nothing is restored
    const before = await fingerprint();
    const write = fs.writeFileSync;
    const spy = (fs as any).writeFileSync = function (p: any, ...rest: any[]) {
      if (String(p).endsWith('.restore-incomplete.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (write as any).call(fs, p, ...rest);
    };
    let err: any;
    try { err = await bs.restoreBackup(good).then(() => null, (e: any) => e); } finally { (fs as any).writeFileSync = write; void spy; }
    expect(err?.code).toBe('RESTORE_MARKER_FAILED');
    expect(await fingerprint()).toEqual(before);
    expect(svc.restoreIncomplete()).toBeNull();
  }, 300_000);
});
