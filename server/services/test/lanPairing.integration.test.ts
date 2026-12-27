/**
 * WP-05 Shop Network pairing on real PostgreSQL, in the test's own empty database, as a Network Main PC.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE).
 */
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `wp05_lan_${Date.now()}`;
const MAIN_DEVICE = randomUUID();
const COUNTER = randomUUID();

describe.skipIf(!url)('Shop Network pairing and device-bound counters (real PostgreSQL)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let ownerToken = '';
  let requestId = '';
  let counterToken = '';
  let counterTerminal = '';
  let mainTerminal = '';
  const saved = { db: process.env.DATABASE_URL, ed: process.env.MYSHOP_EDITION, mode: process.env.MYSHOP_MODE, secret: process.env.JWT_SECRET };
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const asOwner = () => ({ authorization: `Bearer ${ownerToken}` });
  const asCounter = (token = counterToken) => ({ 'x-myshop-device-id': COUNTER, 'x-myshop-device-token': token });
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
    process.env.MYSHOP_EDITION = 'network';
    process.env.MYSHOP_MODE = 'network-main';
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const init = await call('POST', '/api/setup/initialize', {
      shop: { name: 'Network Shop' }, admin: { name: 'Owner', username: 'owner', password: 'owner-pass-123' }, device: { id: MAIN_DEVICE, name: 'MAIN-PC' },
    });
    expect(init.status).toBe(201);
    const login = await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123' });
    ownerToken = login.body.token;
    mainTerminal = (await q("SELECT id FROM shop_terminals WHERE code = 'T-MAIN-01'"))[0].id;
  }, 180_000);

  afterAll(async () => {
    server?.close();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    for (const [k, v] of [['DATABASE_URL', saved.db], ['MYSHOP_EDITION', saved.ed], ['MYSHOP_MODE', saved.mode], ['JWT_SECRET', saved.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  it('a counter asks to join: a request with a 6-character code; asking again returns the same request', async () => {
    const a = await call('POST', '/api/lan/pair-request', { deviceId: COUNTER, deviceName: 'COUNTER-2', appVersion: '1.2.0' });
    expect(a.status).toBe(201);
    expect(a.body.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    const b = await call('POST', '/api/lan/pair-request', { deviceId: COUNTER, deviceName: 'COUNTER-2' });
    expect(b.body).toEqual(a.body);
    requestId = a.body.requestId;
    expect((await call('POST', '/api/lan/pair-request', { deviceId: 'nope' })).status).toBe(400);
    expect((await call('POST', '/api/lan/pair-request', { deviceId: MAIN_DEVICE, deviceName: 'x' })).body.code).toBe('IS_MAIN');
  });

  it('pending until the owner decides; only the owner sees and decides requests', async () => {
    expect((await call('GET', `/api/lan/pair-request/${requestId}?deviceId=${COUNTER}`)).body).toEqual({ status: 'pending' });
    expect((await call('GET', `/api/lan/pair-request/${requestId}?deviceId=${randomUUID()}`)).status).toBe(404);
    expect((await call('GET', '/api/lan/pair-requests')).status).toBe(401);
    const list = await call('GET', '/api/lan/pair-requests', undefined, asOwner());
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ deviceName: 'COUNTER-2', code: expect.any(String), ip: expect.any(String) });
  });

  it('approved: the counter collects its token exactly once; only its SHA-256 is stored', async () => {
    const ap = await call('POST', `/api/lan/pair-requests/${requestId}/approve`, { name: 'Counter 2' }, asOwner());
    expect(ap.status).toBe(200);
    counterTerminal = ap.body.terminalId;
    expect((await call('POST', `/api/lan/pair-requests/${requestId}/approve`, {}, asOwner())).status).toBe(409);
    const first = await call('GET', `/api/lan/pair-request/${requestId}?deviceId=${COUNTER}`);
    expect(first.body).toMatchObject({ status: 'approved', terminalId: counterTerminal, terminalName: 'Counter 2' });
    counterToken = first.body.deviceToken;
    expect(counterToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const second = await call('GET', `/api/lan/pair-request/${requestId}?deviceId=${COUNTER}`);
    expect(second.body).toEqual({ status: 'collected', terminalId: counterTerminal, terminalName: 'Counter 2' });
    const row = (await q('SELECT device_token_hash, device_id FROM shop_terminals WHERE id = $1', [counterTerminal]))[0];
    expect(row.device_id).toBe(COUNTER);
    expect(row.device_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await q('SELECT * FROM shop_terminals'))).not.toContain(counterToken);
    expect(JSON.stringify(await q('SELECT * FROM terminal_pair_requests'))).not.toContain(counterToken);
  });

  it('the counter is recognised only with its token; a wrong token is a stranger', async () => {
    expect((await call('GET', '/api/lan/me', undefined, asCounter())).body).toEqual({ terminalId: counterTerminal, terminalName: 'Counter 2', kind: 'counter' });
    expect((await call('GET', '/api/lan/me', undefined, asCounter('x'.repeat(43)))).status).toBe(401);
    expect((await call('GET', '/api/lan/me', undefined, { 'x-myshop-device-id': COUNTER })).status).toBe(401);
  });

  it('the Main PC is recognised by its device id from this computer only', async () => {
    expect((await call('GET', '/api/lan/me', undefined, { 'x-myshop-device-id': MAIN_DEVICE })).body).toMatchObject({ terminalId: mainTerminal, kind: 'main' });
    const { getLanService } = await import('../lanService.js');
    expect(await getLanService().resolveDevice(MAIN_DEVICE, undefined, '192.168.1.50')).toBeNull();
    expect(await getLanService().resolveDevice(MAIN_DEVICE, undefined, '::ffff:127.0.0.1')).not.toBeNull();
  });

  it('sign-in at the counter binds the session to this counter; a stranger signs in for back office only', async () => {
    const atCounter = await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123', pos_client: true }, asCounter());
    expect(atCounter.status).toBe(200);
    expect(atCounter.body.posTerminalId).toBe(counterTerminal);
    const stranger = await call('POST', '/api/auth/login', { username: 'owner', password: 'owner-pass-123', pos_client: true });
    expect(stranger.status).toBe(200);
    expect(stranger.body.posTerminalId).toBeNull();
    ownerToken = stranger.body.token;
  });

  it('shift open and checkout: only on a registered counter, only for that counter', async () => {
    const none = await call('POST', '/api/shop/shifts/start', { terminalId: counterTerminal, openingCash: 0 }, asOwner());
    expect(none.status).toBe(403);
    // Release 2 (WP-05-2): money writes from a PC that is not an approved counter are refused by the app-wide device
    // guard before the route runs (DEVICE_NOT_APPROVED); nothing is recorded either way.
    expect(none.body.code).toBe('DEVICE_NOT_APPROVED');
    // WP-05-7 (release 2): the terminal is the approved device's own; a terminal named in the request is never used.
    const ok = await call('POST', '/api/shop/shifts/start', { terminalId: mainTerminal, openingCash: 500 }, { ...asOwner(), ...asCounter() });
    expect(ok.status).toBe(201);
    expect(ok.body.terminal_id ?? ok.body.terminalId).toBe(counterTerminal);
    const sale = await call('POST', '/api/shop/sales', { items: [] }, asOwner());
    expect(sale.status).toBe(403);
    expect(sale.body.code).toBe('DEVICE_NOT_APPROVED');
    const saleAtCounter = await call('POST', '/api/shop/sales', { items: [] }, { ...asOwner(), ...asCounter() });
    expect(saleAtCounter.body?.code).not.toBe('DEVICE_NOT_REGISTERED');
    expect(saleAtCounter.body?.code).not.toBe('DEVICE_NOT_APPROVED');
  });

  it('heartbeat: the counter shows online with its address and version', async () => {
    expect((await call('POST', '/api/lan/heartbeat', { appVersion: '1.2.0' }, asCounter())).status).toBe(200);
    const t = (await call('GET', '/api/lan/terminals', undefined, asOwner())).body;
    expect(t.find((x: any) => x.id === counterTerminal)).toMatchObject({ name: 'Counter 2', online: true, paired: true, appVersion: '1.2.0', ip: expect.any(String) });
    expect(t.find((x: any) => x.id === mainTerminal)).toMatchObject({ isMain: true, online: true });
  });

  it('revoke: the next checkout, shift open and heartbeat of that counter are refused at once; the Main PC cannot be revoked', async () => {
    expect((await call('POST', `/api/lan/terminals/${counterTerminal}/revoke`, {}, asOwner())).status).toBe(200);
    expect((await call('POST', '/api/lan/heartbeat', {}, asCounter())).status).toBe(401);
    expect((await call('POST', '/api/shop/sales', { items: [] }, { ...asOwner(), ...asCounter() })).body.code).toBe('DEVICE_NOT_APPROVED');
    expect((await call('POST', '/api/shop/shifts/start', { terminalId: counterTerminal, openingCash: 0 }, { ...asOwner(), ...asCounter() })).body.code).toBe('DEVICE_NOT_APPROVED');
    expect((await call('POST', `/api/lan/terminals/${mainTerminal}/revoke`, {}, asOwner())).body.code).toBe('MAIN_PC');
  });

  it('pair requests are rate limited per address (10 a minute)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await call('POST', '/api/lan/pair-request', { deviceId: randomUUID(), deviceName: `X${i}` })).status);
    expect(codes).toContain(429);
  });
});
