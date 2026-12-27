/**
 * WP-04 first-run setup on real PostgreSQL. Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE):
 * the test makes its own empty database, migrates it, and drops it afterwards, because setup is only allowed while
 * no shop exists.
 */
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `wp04_setup_${Date.now()}`;
const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';

const body = (over: Record<string, any> = {}) => ({
  shop: { name: 'Karim General Store', phone: '0300-1234567', address: 'Shop 12, Main Bazar', currency: 'PKR', timezone: 'Asia/Karachi', taxId: '1234567-8', ...(over.shop || {}) },
  admin: { name: 'Abdul Karim', username: 'karim', password: 'correct horse 42', ...(over.admin || {}) },
  receipt: { paperWidth: '58', header: 'Karim General Store', footer: 'Shukriya!', printerName: 'XP-80C', ...(over.receipt || {}) },
  device: { id: DEVICE, name: 'COUNTER-1', ...(over.device || {}) },
});

describe.skipIf(!url)('first-run setup: /api/setup/initialize (real PostgreSQL, own empty database)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  const saved = { db: process.env.DATABASE_URL, ed: process.env.MYSHOP_EDITION, secret: process.env.JWT_SECRET };
  const post = async (path: string, b: unknown) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    process.env.DATABASE_URL = u.toString();
    process.env.MYSHOP_EDITION = 'simple';
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);

  afterAll(async () => {
    server?.close();
    const { getDatabaseService } = await import('../databaseService.js');
    await (getDatabaseService() as any).close?.().catch?.(() => {});
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    for (const [k, v] of [['DATABASE_URL', saved.db], ['MYSHOP_EDITION', saved.ed], ['JWT_SECRET', saved.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  it('a fresh database reports not provisioned', async () => {
    const s = await (await fetch(base + '/api/setup/status')).json();
    expect(s).toMatchObject({ provisioned: false, edition: 'simple', shopName: null });
  });

  it('validation names the field and saves nothing', async () => {
    expect((await post('/api/setup/initialize', body({ admin: { password: 'short' } }))).body.field).toBe('admin.password');
    expect((await post('/api/setup/initialize', body({ admin: { username: 'a b' } }))).body.field).toBe('admin.username');
    expect((await post('/api/setup/initialize', body({ shop: { timezone: 'Mars/Olympus' } }))).body.field).toBe('shop.timezone');
    expect((await post('/api/setup/initialize', body({ device: { id: 'not-a-uuid' } }))).body.field).toBe('device.id');
    expect(await q('SELECT count(*)::int AS n FROM tenants')).toEqual([{ n: 0 }]);
  });

  it('the same setup sent twice at the same moment (double click, retry): exactly one shop, the other gets 409', async () => {
    const [a, b] = await Promise.all([post('/api/setup/initialize', body()), post('/api/setup/initialize', body())]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const won = a.status === 201 ? a : b;
    expect(won.body).toMatchObject({ provisioned: true, username: 'karim', edition: 'simple' });
    expect(await q('SELECT count(*)::int AS n FROM tenants')).toEqual([{ n: 1 }]);
  });

  it('the shop, owner, branch, terminal (this PC), warehouse, settings and chart of accounts exist', async () => {
    const [t] = await q('SELECT id, name, slug, timezone, phone FROM tenants');
    expect(t).toMatchObject({ slug: 'standalone', timezone: 'Asia/Karachi', phone: '0300-1234567' });
    const users = await q('SELECT username, role, is_active, password FROM users WHERE tenant_id = $1', [t.id]);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ username: 'karim', role: 'admin', is_active: true });
    expect(users[0].password).toMatch(/^\$2[aby]\$/);
    const branches = await q('SELECT id, code FROM shop_branches WHERE tenant_id = $1', [t.id]);
    expect(branches).toEqual([{ id: branches[0].id, code: 'MAIN' }]);
    expect(await q('SELECT id FROM shop_warehouses WHERE tenant_id = $1', [t.id])).toEqual([{ id: branches[0].id }]);
    expect(await q('SELECT name, device_id, branch_id FROM shop_terminals WHERE tenant_id = $1', [t.id])).toEqual([{ name: 'COUNTER-1', device_id: DEVICE, branch_id: branches[0].id }]);
    expect(await q('SELECT currency FROM shop_settings WHERE tenant_id = $1', [t.id])).toEqual([{ currency: 'PKR' }]);
    expect((await q('SELECT receipt_width, shop_name, tax_id, footer_message FROM pos_receipt_settings WHERE tenant_id = $1', [t.id]))[0]).toEqual({ receipt_width: '58mm', shop_name: 'Karim General Store', tax_id: '1234567-8', footer_message: 'Shukriya!' });
    expect((await q('SELECT default_printer_name FROM pos_settings WHERE tenant_id = $1', [t.id]))[0].default_printer_name).toBe('XP-80C');
    const coa = await q('SELECT count(*)::int AS n FROM accounts WHERE tenant_id = $1', [t.id]);
    expect(coa[0].n).toBeGreaterThan(20);
  });

  it('afterwards: status says provisioned, a second setup is refused, sign-up and the company list do not exist', async () => {
    expect(await (await fetch(base + '/api/setup/status')).json()).toMatchObject({ provisioned: true, shopName: 'Karim General Store' });
    const again = await post('/api/setup/initialize', body());
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_PROVISIONED');
    expect((await post('/api/auth/register', { name: 'x', email: 'x@x', username: 'x', password: 'xxxxxxxx' })).status).toBe(404);
    expect((await fetch(base + '/api/auth/organizations')).status).toBe(404);
  });

  it('the owner signs in at the desktop POS (no company picker) and gets this PC\'s terminal', async () => {
    const r = await post('/api/auth/login', { username: 'karim', password: 'correct horse 42', posClient: true });
    expect(r.status).toBe(200);
    expect(r.body.token).toBeTruthy();
    expect(r.body.user?.role ?? r.body.role).toBe('admin');
    const wrong = await post('/api/auth/login', { username: 'karim', password: 'wrong password', posClient: true });
    expect(wrong.status).toBe(401);
    // A company id remembered by the browser from an earlier shop (reinstall, restore) never locks the owner out.
    const stale = await post('/api/auth/login', { username: 'karim', password: 'correct horse 42', org_id: 'tenant_from_an_earlier_shop' });
    expect(stale.status).toBe(200);
  });
});
