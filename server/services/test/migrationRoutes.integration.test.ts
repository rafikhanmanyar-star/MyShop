/**
 * Migration package END TO END over HTTP on the real app, with the real pg_dump / pg_restore and real picture files:
 * upload -> preview -> post (the pre-migration backup is made for real) -> duplicate refused -> RESTORE the pre-migration backup
 * -> the database AND the pictures are back to the state before the migration -> the same package posts again.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE).
 */
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `mig_http_${Date.now()}`;
const bundled = path.resolve(__dirname, '../../../build/runtime/pgsql/bin');

describe.skipIf(!url)('migration package over HTTP, with a real backup and restore (real PostgreSQL)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let token = '';
  let root = '';
  let cwd = '';
  let zip: Buffer;
  let backupDir = '';
  let destTenant = '';
  const saved = { ...process.env };
  const pdir = () => path.join(root, 'uploads', 'product');
  const call = async (method: string, p: string, body?: unknown, raw?: Buffer, auth = true) => {
    const headers: Record<string, string> = {};
    if (auth && token) headers.authorization = `Bearer ${token}`;
    if (raw) headers['content-type'] = 'application/zip';
    else if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: raw ? new Uint8Array(raw) : body === undefined ? undefined : JSON.stringify(body) });
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, body: ct.includes('json') ? await r.json().catch(() => null) : Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };
  const folder = () => fs.readdirSync(pdir()).sort();

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-http-'));
    backupDir = path.join(root, 'backups');
    fs.mkdirSync(pdir(), { recursive: true });
    cwd = process.cwd();
    process.chdir(root);
    Object.assign(process.env, { DATABASE_URL: u.toString(), MYSHOP_EDITION: 'simple', BACKUP_DIR: backupDir, MYSHOP_APP_VERSION: '1.2.9' });
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    if (fs.existsSync(path.join(bundled, 'pg_dump.exe'))) process.env.PG_BIN_DIR = bundled;
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    // the new shop through the real setup
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await call('POST', '/api/setup/initialize', { shop: { name: 'New Shop' }, admin: { name: 'Owner', username: 'newowner', password: 'owner-pass-123' } }, undefined, false)).status).toBe(201);
    token = (await call('POST', '/api/auth/login', { username: 'newowner', password: 'owner-pass-123' }, undefined, false)).body.token;
    // the old shop (another tenant of the same throwaway database) and its package
    const { services } = await import('../corrections/test/kit.js');
    const { buildOldShop } = await import('../migration/test/oldShop.js');
    const S = await services();
    const old = await buildOldShop(S, 'ht', path.join(root, 'uploads'));
    zip = (await (await import('../migration/migrationService.js')).getMigrationService().exportPackage(old.shop.tenantId)).zip;
    destTenant = (await q(`SELECT id FROM tenants WHERE name = 'New Shop'`))[0].id;
  }, 240_000);

  afterAll(async () => {
    server?.close();
    process.chdir(cwd);
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }, 60_000);

  const state = async () => (await q(
    `SELECT (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1)::int AS products, (SELECT COUNT(*) FROM shop_inventory_movements WHERE tenant_id = $1)::int AS movements,
            (SELECT COUNT(*) FROM inventory_batches WHERE tenant_id = $1)::int AS batches, (SELECT COUNT(*) FROM migration_packages WHERE tenant_id = $1)::int AS packages`, [destTenant]))[0];

  let preMigrationBackup = '';
  let filesBefore: string[] = [];

  it('needs the owner to sign in; the export is available (owner), a garbage upload is refused', async () => {
    expect((await call('POST', '/api/shop/data/migration/preview', undefined, zip, false)).status).toBe(401);
    expect((await call('GET', '/api/shop/data/migration/export', undefined, undefined, false)).status).toBe(401);
    const bad = await call('POST', '/api/shop/data/migration/preview', undefined, Buffer.from('this is not a zip file at all'));
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('PACKAGE_FILE_INVALID');
    const ex = await call('GET', '/api/shop/data/migration/export');
    expect(ex.status).toBe(200);
    expect(ex.headers.get('content-type')).toBe('application/zip');
    expect(ex.headers.get('x-myshop-migration-package')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('preview over HTTP: the file is streamed to disk, checked, and nothing is written', async () => {
    filesBefore = folder();
    const before = await state();
    const r = await call('POST', '/api/shop/data/migration/preview', undefined, zip);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.analysis).toMatchObject({ canPost: true, skus: { total: 8, toCreate: 8 }, images: { included: 3, missing: 1, corrupt: 1 } });
    expect(await state()).toEqual(before);
    expect(folder()).toEqual(filesBefore);
  }, 60_000);

  it('post: the REAL pre-migration backup (database + pictures) is made, everything reconciles to zero, the same package is then refused', async () => {
    const pv = await call('POST', '/api/shop/data/migration/preview', undefined, zip);
    const r = await call('POST', '/api/shop/data/migration/post', { stagingId: pv.body.stagingId, decisions: { reviewDefault: 'import-where-allowed' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.result).toBe('PASS');
    expect(r.body.report.checks.every((c: any) => c.ok)).toBe(true);
    preMigrationBackup = r.body.backup;
    expect(preMigrationBackup).toMatch(/_pre-migration\.dump$/);
    const sc = JSON.parse(fs.readFileSync(path.join(backupDir, `${preMigrationBackup}.json`), 'utf8'));
    expect(sc).toMatchObject({ verified: true, kind: 'pre-migration', pictures: { count: filesBefore.length } });
    expect(fs.existsSync(path.join(backupDir, `${preMigrationBackup}.pictures`, 'PICTURES.json'))).toBe(true);
    expect(await state()).toMatchObject({ products: 8, movements: 6, batches: 7, packages: 1 });
    expect(folder().filter((f) => f.startsWith('migration-'))).toHaveLength(3);

    const again = await call('POST', '/api/shop/data/migration/preview', undefined, zip);
    const refused = await call('POST', '/api/shop/data/migration/post', { stagingId: again.body.stagingId, decisions: { reviewDefault: 'import-where-allowed' } });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PACKAGE_ALREADY_POSTED');
    expect(await state()).toMatchObject({ products: 8, movements: 6, packages: 1 });

    const list = await call('GET', '/api/shop/data/migration/packages');
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ package_id: r.body.packageId, result: 'PASS' });
    const one = await call('GET', `/api/shop/data/migration/packages/${r.body.packageId}`);
    expect(one.body.report.result).toBe('PASS');
  }, 180_000);

  it('PHYSICAL: restoring the pre-migration backup returns the database AND the product pictures to the state before the migration; the package can then be posted again', async () => {
    const before = await state();
    expect(before.products).toBe(8);
    const r = await call('POST', '/api/shop/data/backups/restore', { filename: preMigrationBackup, shopName: 'New Shop', password: 'owner-pass-123' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.pictures).toMatchObject({ removed: 3 });
    expect(await state()).toMatchObject({ products: 0, movements: 0, batches: 0, packages: 0 });
    expect(folder()).toEqual(filesBefore); // the migrated pictures are gone, the earlier ones are exactly as they were
    // the registry went back with the database, so the package is not "burned": the restore undid the whole migration
    const pv = await call('POST', '/api/shop/data/migration/preview', undefined, zip);
    expect(pv.body.analysis.canPost).toBe(true);
    const again = await call('POST', '/api/shop/data/migration/post', { stagingId: pv.body.stagingId, decisions: { reviewDefault: 'import-where-allowed' } });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.result).toBe('PASS');
    expect(await state()).toMatchObject({ products: 8, movements: 6, batches: 7, packages: 1 });
  }, 240_000);
});
