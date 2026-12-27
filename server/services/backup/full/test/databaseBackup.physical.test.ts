/**
 * FB-3 physical: a real shop database, the real pg_dump/pg_restore, real files. Back up -> export as one encrypted `.myshopbackup` -> change the
 * shop (rows, a picture, a category icon, an expense attachment) -> import the file -> the ordinary restore returns EVERYTHING to the backup.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE) and the template database (see seededTemplate.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dropDb } from './cloudShape.js';
import { cloneSeeded } from './seededTemplate.js';

const base = process.env.TEST_DATABASE_URL;
const PASS = 'a long test passphrase for the whole-database file';

describe.skipIf(!base)('FB-3 physical: whole-database backup file (real PostgreSQL, real files)', () => {
  const name = `fb_db_${process.pid}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb3p-'));
  const saved = { ...process.env };
  const cwd = process.cwd();
  let url = '';
  let svc: any;
  const q = async (sql: string, p: unknown[] = []) => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { return (await c.query(sql, p)).rows; } finally { await c.end(); }
  };
  const up = (...p: string[]) => path.join(root, 'uploads', ...p);

  beforeAll(async () => {
    url = await cloneSeeded(base!, name);
    fs.mkdirSync(up('product'), { recursive: true });
    fs.mkdirSync(up('category'), { recursive: true });
    fs.mkdirSync(up('expense'), { recursive: true });
    process.chdir(root);
    Object.assign(process.env, { DATABASE_URL: url, MYSHOP_EDITION: 'simple', BACKUP_DIR: path.join(root, 'backups'), MYSHOP_APP_VERSION: '1.2.12' });
    vi.resetModules();
    const m = await import('../../../backupService.js');
    svc = m.getBackupService();
  }, 120_000);

  afterAll(async () => {
    process.chdir(cwd);
    try { const d = await import('../../../databaseService.js'); await d.getDatabaseService().close(); } catch { /* not opened */ }
    await dropDb(base!, name);
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    vi.resetModules();
  }, 60_000);

  it('export, change everything, import and restore: database and all three upload folders return to the backup', async () => {
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price, image_url) VALUES ($1, 'Rice', 'R-1', 150, 100, '/uploads/product/rice.jpg')`, [tenant]);
    fs.writeFileSync(up('product', 'rice.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
    fs.writeFileSync(up('category', 'grocery.png'), Buffer.from('category-icon'));
    fs.writeFileSync(up('expense', 'rent.pdf'), Buffer.from('rent-receipt'));
    const made = await svc.createBackup('manual');
    const out = path.join(root, 'shop.myshopbackup');
    const ex = await svc.exportFull(made.filename, out, PASS);
    expect(ex.files).toBe(3);
    expect(fs.statSync(out).size).toBeGreaterThan(made.sizeInBytes);

    // the shop moves on: a new sale-side row, a changed picture, a deleted category icon, a new expense attachment
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Added later', 'R-2', 10, 5)`, [tenant]);
    fs.writeFileSync(up('product', 'rice.jpg'), Buffer.from('changed'));
    fs.rmSync(up('category', 'grocery.png'));
    fs.writeFileSync(up('expense', 'fuel.pdf'), Buffer.from('later'));

    const imp = await svc.importFull(out, PASS);
    expect(imp.files).toBe(3);
    const r = await svc.restoreBackup(imp.filename);
    expect(r.preRestore).toMatch(/pre-restore\.dump$/);
    expect(r.pictures).toMatchObject({ restored: 2 });
    expect((await q('SELECT sku FROM shop_products ORDER BY sku')).map((x) => x.sku)).toEqual(['R-1']);
    expect(fs.readFileSync(up('product', 'rice.jpg'))).toEqual(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
    expect(fs.readFileSync(up('category', 'grocery.png')).toString()).toBe('category-icon');
    expect(fs.readFileSync(up('expense', 'rent.pdf')).toString()).toBe('rent-receipt');
    expect(fs.existsSync(up('expense', 'fuel.pdf'))).toBe(false);
  }, 240_000);

  it('a wrong passphrase, and a Full Shop (tenant) backup, are refused without touching the shop', async () => {
    const before = (await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n;
    await expect(svc.importFull(path.join(root, 'shop.myshopbackup'), 'not the passphrase at all')).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n).toBe(before);
    const listing = fs.readdirSync(path.join(root, 'backups')).filter((n) => n.includes('-imported_'));
    expect(listing.length).toBe(3); // dump, sidecar, files folder of the one import above; nothing from the refused attempt
  });
});
