/**
 * 1.2.9-uat: a backup carries the product pictures and a restore brings database AND pictures back to the state of the backup.
 * Physical on the dev PC: a real database, the real pg_dump / pg_restore of the bundled runtime, real picture files in a real folder.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE).
 */
import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `mig_pic_${Date.now()}`;
const bundled = path.resolve(__dirname, '../../../build/runtime/pgsql/bin');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const jpg = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32, n), Buffer.from([0xff, 0xd9])]);

describe.skipIf(!url)('backup and restore keep the product pictures (real PostgreSQL, real files)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let token = '';
  let root = '';
  let backupDir = '';
  let second = '';
  let cwd = '';
  let tenant = '';
  const saved = { ...process.env };
  const pdir = () => path.join(root, 'uploads', 'product');
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };
  const folder = () => Object.fromEntries(fs.readdirSync(pdir()).sort().map((f) => [f, sha(fs.readFileSync(path.join(pdir(), f)))]));
  const restore = (filename: string) => call('POST', '/api/shop/data/backups/restore', { filename, shopName: 'Pic Shop', password: 'owner-pass-123' });

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-pic-root-'));
    backupDir = path.join(root, 'backups');
    second = path.join(root, 'usb');
    fs.mkdirSync(pdir(), { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    cwd = process.cwd();
    process.chdir(root); // the pictures folder is <cwd>/uploads, exactly as in the installed app (cwd = the data folder)
    Object.assign(process.env, { DATABASE_URL: u.toString(), MYSHOP_EDITION: 'simple', BACKUP_DIR: backupDir, MYSHOP_APP_VERSION: '1.2.9' });
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    if (fs.existsSync(path.join(bundled, 'pg_dump.exe'))) process.env.PG_BIN_DIR = bundled;
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await call('POST', '/api/setup/initialize', { shop: { name: 'Pic Shop' }, admin: { name: 'Owner', username: 'owner', password: 'owner-pass-123' } })).status).toBe(201);
    token = (await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123' })).body.token;
    tenant = (await q('SELECT id FROM tenants'))[0].id;
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(pdir(), `p${i}.jpg`), jpg(i));
      await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price, image_url) VALUES ($1, $2, $3, 100, 60, $4)`, [tenant, `Item ${i}`, `S-${i}`, `/uploads/product/p${i}.jpg`]);
    }
  }, 180_000);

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

  let backup = '';
  let picturesAtBackup: Record<string, string> = {};

  it('a backup keeps the pictures next to the dump: a list with SHA-256, every file, and the list recorded in the sidecar', async () => {
    picturesAtBackup = folder();
    const r = await call('POST', '/api/shop/data/backups');
    expect(r.status).toBe(201);
    backup = r.body.filename;
    const dir = path.join(backupDir, `${backup}.pictures`);
    const sc = JSON.parse(fs.readFileSync(path.join(backupDir, `${backup}.json`), 'utf8'));
    expect(sc.pictures).toMatchObject({ count: 6 });
    const man = JSON.parse(fs.readFileSync(path.join(dir, 'PICTURES.json'), 'utf8'));
    expect(Object.keys(man.files).sort()).toEqual(Object.keys(picturesAtBackup).map((f) => `product/${f}`));
    for (const [rel, f] of Object.entries<any>(man.files)) expect(sha(fs.readFileSync(path.join(dir, rel)))).toBe(f.sha256);
    expect(sc.pictures.manifestSha256).toBe(sha(fs.readFileSync(path.join(dir, 'PICTURES.json'))));
    expect((await call('GET', '/api/shop/data/backups')).body[0]).toMatchObject({ filename: backup, pictures: 6 });
  }, 120_000);

  it('PHYSICAL: after a "migration" added pictures, changed one and removed one, a restore returns the database AND the pictures to the backup', async () => {
    // what a migration (or any later work) does to the pictures and the items
    fs.writeFileSync(path.join(pdir(), 'migrated-1.jpg'), jpg(91));
    fs.writeFileSync(path.join(pdir(), 'migrated-2.jpg'), jpg(92));
    fs.writeFileSync(path.join(pdir(), 'p0.jpg'), jpg(77)); // changed
    fs.rmSync(path.join(pdir(), 'p1.jpg')); // removed
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price, image_url) VALUES ($1, 'Migrated', 'MIG-1', 1, 1, '/uploads/product/migrated-1.jpg')`, [tenant]);
    expect(folder()).not.toEqual(picturesAtBackup);
    const r = await restore(backup);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.pictures).toMatchObject({ restored: 2, removed: 2 });
    expect(folder()).toEqual(picturesAtBackup);
    expect((await q(`SELECT count(*)::int AS n FROM shop_products WHERE sku = 'MIG-1'`))[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM shop_products`))[0].n).toBe(6);
    // the state before the restore is kept too, WITH its pictures (so a restore can itself be undone)
    const pre = r.body.preRestore as string;
    const psc = JSON.parse(fs.readFileSync(path.join(backupDir, `${pre}.json`), 'utf8'));
    expect(psc.pictures.count).toBe(7); // p0 (changed), p2..p5, migrated-1, migrated-2
    expect(fs.existsSync(path.join(backupDir, `${pre}.pictures`, 'product', 'migrated-1.jpg'))).toBe(true);
  }, 180_000);

  it('a backup whose pictures were damaged or lost is refused BEFORE anything changes', async () => {
    const copy = backup.replace('_manual.dump', '_auto.dump').replace(/_(\d{8})-(\d{6})_/, '_$1-000011_');
    fs.copyFileSync(path.join(backupDir, backup), path.join(backupDir, copy));
    fs.copyFileSync(path.join(backupDir, `${backup}.json`), path.join(backupDir, `${copy}.json`));
    fs.cpSync(path.join(backupDir, `${backup}.pictures`), path.join(backupDir, `${copy}.pictures`), { recursive: true, dereference: true });
    fs.writeFileSync(path.join(backupDir, `${copy}.pictures`, 'product', 'p3.jpg'), jpg(200)); // bytes changed
    fs.writeFileSync(path.join(pdir(), 'later.jpg'), jpg(55)); // work done after the backup must survive a refused restore
    await q(`DELETE FROM shop_products WHERE sku = 'S-2'`);
    const before = folder();
    const r = await restore(copy);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('PICTURES_DAMAGED');
    expect(folder()).toEqual(before);
    expect((await q(`SELECT count(*)::int AS n FROM shop_products`))[0].n).toBe(5);
    fs.rmSync(path.join(backupDir, `${copy}.pictures`, 'product', 'p3.jpg'));
    expect((await restore(copy)).body.code).toBe('PICTURES_DAMAGED'); // a missing picture is damage too
  }, 180_000);

  it('the second copy (USB) gets the pictures too, verified; retention removes the pictures folder together with the dump', async () => {
    await call('PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30', secondFolder: second, keepSecond: 14 });
    const r = await call('POST', '/api/shop/data/backups');
    expect(r.status).toBe(201);
    expect(r.body.secondCopy).toBeTruthy();
    const dest = path.join(second, `${r.body.filename}.pictures`);
    expect(fs.existsSync(path.join(dest, 'PICTURES.json'))).toBe(true);
    expect(fs.readdirSync(path.join(dest, 'product')).length).toBe(folderCount());
    // a real copy, not a link: it survives the loss of the original folder
    expect(fs.statSync(path.join(dest, 'product', 'p2.jpg')).nlink).toBe(1);
    const { planRetention } = await import('../backup/retention.js');
    const items = Array.from({ length: 13 }, (_, i) => ({ filename: `f${i}`, kind: 'pre-migration' as const, createdAt: new Date(2026, 0, i + 1).toISOString(), verified: true }));
    expect(planRetention(items, new Date(2026, 5, 1))).toEqual(['f0', 'f1', 'f2']); // the newest 10 pre-migration backups are kept
  }, 120_000);

  const folderCount = () => fs.readdirSync(pdir()).length;

  it('an older backup (made before pictures were kept) restores the database and leaves the pictures alone, and says so', async () => {
    const old = backup.replace('_manual.dump', '_auto.dump').replace(/_(\d{8})-(\d{6})_/, '_$1-000012_');
    fs.copyFileSync(path.join(backupDir, backup), path.join(backupDir, old));
    const sc = JSON.parse(fs.readFileSync(path.join(backupDir, `${backup}.json`), 'utf8'));
    delete sc.pictures;
    fs.writeFileSync(path.join(backupDir, `${old}.json`), JSON.stringify(sc));
    fs.writeFileSync(path.join(pdir(), 'keep-me.jpg'), jpg(66));
    const r = await restore(old);
    expect(r.status).toBe(200);
    expect(r.body.pictures).toBeNull();
    expect(fs.existsSync(path.join(pdir(), 'keep-me.jpg'))).toBe(true);
    const list = (await call('GET', '/api/shop/data/backups')).body;
    expect(list.find((e: any) => e.filename === old).pictures).toBeNull();
  }, 180_000);
});
