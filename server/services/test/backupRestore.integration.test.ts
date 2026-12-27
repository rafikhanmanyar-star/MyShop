/**
 * WP-12 backup and restore drill on real PostgreSQL (own empty database, bundled pg tools when present).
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
const dbName = `wp12_backup_${Date.now()}`;
const bundled = path.resolve(__dirname, '../../../build/runtime/pgsql/bin');

describe.skipIf(!url)('backup and restore drill (real PostgreSQL)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let token = '';
  let backupDir = '';
  let svc: typeof import('../backupService.js');
  const saved = { ...process.env };
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };
  /** Row counts + a content checksum of the tables a shop cares about. */
  const fingerprint = async () => {
    const out: Record<string, string> = {};
    for (const t of ['shop_products', 'tenants', 'users', 'accounts', 'shop_terminals']) {
      out[t] = (await q(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS f FROM ${t} x`))[0].f;
    }
    return out;
  };

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp12-backups-'));
    Object.assign(process.env, { DATABASE_URL: u.toString(), MYSHOP_EDITION: 'simple', BACKUP_DIR: backupDir, MYSHOP_APP_VERSION: '1.2.0' });
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    if (fs.existsSync(path.join(bundled, 'pg_dump.exe'))) process.env.PG_BIN_DIR = bundled;
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    svc = await import('../backupService.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await call('POST', '/api/setup/initialize', { shop: { name: 'Drill Shop' }, admin: { name: 'Owner', username: 'owner', password: 'owner-pass-123' } })).status).toBe(201);
    token = (await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123' })).body.token;
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    for (let i = 0; i < 25; i++) {
      await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, $2, $3, $4, $5)`, [tenant, `Item ${i}`, `SKU-${i}`, 100 + i, 60 + i]);
    }
  }, 180_000);

  afterAll(async () => {
    server?.close();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    fs.rmSync(backupDir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }, 60_000);

  let backup = '';
  let before: Record<string, string> = {};

  it('Back up now: a verified custom-format dump with its sidecar (SHA-256, versions, row counts)', async () => {
    const r = await call('POST', '/api/shop/data/backups');
    expect(r.status).toBe(201);
    backup = r.body.filename;
    expect(backup).toMatch(/^myshop_drill-shop_\d{8}-\d{6}_1\.2\.0_manual\.dump$/);
    const sc = JSON.parse(fs.readFileSync(path.join(backupDir, `${backup}.json`), 'utf8'));
    expect(sc).toMatchObject({ verified: true, kind: 'manual', appVersion: '1.2.0', rowCounts: { products: 25 } });
    expect(sc.sha256).toBe(await svc.sha256File(path.join(backupDir, backup)));
    expect(sc.schemaVersion).toBe(svc.appSchemaVersion());
    expect(fs.readFileSync(path.join(backupDir, backup)).subarray(0, 5).toString()).toBe('PGDMP');
    const list = await call('GET', '/api/shop/data/backups');
    expect(list.body[0]).toMatchObject({ filename: backup, verified: true, kind: 'manual' });
    const st = await call('GET', '/api/shop/data/backups/status');
    expect(st.body).toMatchObject({ state: 'ok', last: { filename: backup } });
    before = await fingerprint();
  }, 60_000);

  it('a damaged backup (bytes flipped) is refused', async () => {
    const bad = backup.replace('_manual.dump', '_auto.dump').replace(/_(\d{8})-(\d{6})_/, '_$1-000001_');
    const buf = fs.readFileSync(path.join(backupDir, backup));
    buf[Math.floor(buf.length / 2)] ^= 0xff;
    fs.writeFileSync(path.join(backupDir, bad), buf);
    fs.copyFileSync(path.join(backupDir, `${backup}.json`), path.join(backupDir, `${bad}.json`));
    const r = await call('POST', '/api/shop/data/backups/restore', { filename: bad, shopName: 'Drill Shop', password: 'owner-pass-123' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DAMAGED');
  });

  it('a backup from a newer MyShop is refused', async () => {
    const newer = backup.replace('_manual.dump', '_auto.dump').replace(/_(\d{8})-(\d{6})_/, '_$1-000002_');
    fs.copyFileSync(path.join(backupDir, backup), path.join(backupDir, newer));
    const sc = JSON.parse(fs.readFileSync(path.join(backupDir, `${backup}.json`), 'utf8'));
    fs.writeFileSync(path.join(backupDir, `${newer}.json`), JSON.stringify({ ...sc, schemaVersion: 999, appVersion: '9.9.9' }));
    const r = await call('POST', '/api/shop/data/backups/restore', { filename: newer, shopName: 'Drill Shop', password: 'owner-pass-123' });
    expect(r.body.code).toBe('NEWER_BACKUP');
  });

  it('restore needs the exact shop name and the owner password', async () => {
    expect((await call('POST', '/api/shop/data/backups/restore', { filename: backup, shopName: 'Other', password: 'owner-pass-123' })).body.code).toBe('SHOP_NAME_MISMATCH');
    expect((await call('POST', '/api/shop/data/backups/restore', { filename: backup, shopName: 'drill shop', password: 'wrong' })).body.code).toBe('BAD_PASSWORD');
  });

  it('drill: delete data → restore → identical data; a pre-restore backup was made first', async () => {
    await q('DELETE FROM shop_products');
    expect((await fingerprint()).shop_products).toBe('0:');
    const r = await call('POST', '/api/shop/data/backups/restore', { filename: backup, shopName: 'Drill Shop', password: 'owner-pass-123' });
    expect(r.status).toBe(200);
    expect(r.body.preRestore).toMatch(/_pre-restore\.dump$/);
    expect(fs.existsSync(path.join(backupDir, r.body.preRestore))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(backupDir, `${r.body.preRestore}.json`), 'utf8')).rowCounts.products).toBe(0);
    expect(await fingerprint()).toEqual(before);
    // The API still works on the same connection pool afterwards.
    expect((await call('GET', '/api/shop/data/backups')).status).toBe(200);
    const renewed = await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123' });
    expect(renewed.status).toBe(200);
    expect(renewed.body.token).toBeTruthy();
    // A new login replaces the prior session. Use it for the subsequent restore checks.
    token = renewed.body.token;
  }, 180_000);

  it('a restore that fails part-way changes nothing (one transaction)', async () => {
    const legacy = `myshop-backup-2026-09-28T00-00-00.sql`;
    fs.writeFileSync(path.join(backupDir, legacy), 'DELETE FROM shop_products;\nSELECT 1/0;\n');
    const r = await call('POST', '/api/shop/data/backups/restore', { filename: legacy, shopName: 'Drill Shop', password: 'owner-pass-123' });
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('RESTORE_FAILED');
    expect(await fingerprint()).toEqual(before);
  }, 120_000);

  it('while a restore runs, other requests get 503 MAINTENANCE; health still answers', async () => {
    svc.maintenance.active = true;
    svc.maintenance.reason = 'Restoring a backup';
    try {
      const r = await call('GET', '/api/shop/data/backups');
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('MAINTENANCE');
      const h = await call('GET', '/api/health');
      expect(h.status).toBe(200);
      expect(h.body.maintenance).toBe('Restoring a backup');
    } finally {
      svc.maintenance.active = false;
    }
  });

  it('second copy: a folder that is missing is a warning, the backup itself succeeds; a present folder gets a checked copy', async () => {
    const missing = path.join(backupDir, '..', `no-such-usb-${Date.now()}`);
    expect((await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30', secondFolder: missing })).status).toBe(200);
    const a = await call('POST', '/api/shop/data/backups');
    expect(a.status).toBe(201);
    expect(a.body.secondCopy).toBeNull();
    expect((await call('GET', '/api/shop/data/backups/status')).body.secondCopyWarning).toMatch(/not available/);
    const usb = fs.mkdtempSync(path.join(os.tmpdir(), 'wp12-usb-'));
    try {
      await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30', secondFolder: usb });
      const b = await call('POST', '/api/shop/data/backups');
      expect(b.body.secondCopy).toBe(path.join(usb, b.body.filename));
      expect(await svc.sha256File(b.body.secondCopy)).toBe(JSON.parse(fs.readFileSync(path.join(backupDir, `${b.body.filename}.json`), 'utf8')).sha256);
      expect((await call('GET', '/api/shop/data/backups')).body.find((x: any) => x.filename === b.body.filename).secondCopy).toBe(true);
    } finally {
      await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30', secondFolder: null });
      fs.rmSync(usb, { recursive: true, force: true });
    }
    expect((await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '25:00' })).body.code).toBe('BAD_TIME');
    expect((await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30', secondFolder: 'relative\\path' })).body.code).toBe('BAD_FOLDER');
  });
});
