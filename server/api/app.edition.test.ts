import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Exercise composition without the separately tested edge. Real host tests use editionRouter.test.ts.
vi.mock('../middleware/cloudRouting.js', () => ({ cloudRouting: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../services/databaseService.js', () => ({
  getDatabaseService: () => ({
    healthCheck: async () => true,
    query: async () => [],
    getType: () => 'postgres',
  }),
}));

let server: Server | null = null;

async function boot(edition: string): Promise<string> {
  process.env.MYSHOP_EDITION = edition;
  vi.resetModules();
  const { createApp } = await import('./app.js');
  const app = createApp();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  delete process.env.MYSHOP_EDITION;
  if (server) await new Promise((r) => server!.close(r));
  server = null;
});

const CLOUD_ONLY_PATHS: [string, string][] = [
  ['GET', '/api/mobile/shop/demo'],
  ['GET', '/api/rider/me'],
  ['POST', '/api/platform/auth/login'],
  ['GET', '/api/shop/order-center'],
  ['GET', '/api/shop/mobile-orders'],
  ['GET', '/api/shop/voice-orders'],
  ['GET', '/api/shop/forecast'],
  ['GET', '/api/shop/customer-feedback'],
];

describe.each(['simple', 'network'])('%s edition app', (edition) => {
  it('does not mount cloud-only surfaces', async () => {
    const base = await boot(edition);
    for (const [method, p] of CLOUD_ONLY_PATHS) {
      const res = await fetch(base + p, { method });
      expect(res.status, `${method} ${p}`).toBe(404);
    }
  }, 60_000);

  it('reports the edition on /api/health and /api/setup/status', async () => {
    const base = await boot(edition);
    const health = await fetch(base + '/api/health');
    expect(health.status).toBe(200);
    const body = await health.json();
    expect(body.edition).toBe(edition);
    expect(body.mode).toBe(edition === 'simple' ? 'simple' : 'network-main');
    expect(typeof body.appVersion).toBe('string');

    const status = await (await fetch(base + '/api/setup/status')).json();
    expect(status).toEqual({ provisioned: false, edition, mode: body.mode, shopName: null });
  }, 60_000);
});

describe('cloud edition app', () => {
  it('keeps cloud-only surfaces mounted', async () => {
    const base = await boot('cloud');
    const login = await fetch(base + '/api/platform/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(login.status).not.toBe(404);
    // Route exists; tenant middleware rejects the unauthenticated request instead of 404.
    expect((await fetch(base + '/api/shop/order-center')).status).not.toBe(404);
    expect((await fetch(base + '/api/setup/status')).status).toBe(404);
  }, 60_000);
});

describe('first-run setup (WP-04) is offline-only', () => {
  it('Cloud has no /api/setup/initialize', async () => {
    const base = await boot('cloud');
    const r = await fetch(base + '/api/setup/initialize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(404);
  }, 60_000);

  it('a Network counter has no shop of its own to set up', async () => {
    process.env.MYSHOP_MODE = 'network-terminal';
    try {
      const base = await boot('network');
      const r = await fetch(base + '/api/setup/initialize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(r.status).toBe(404);
    } finally {
      delete process.env.MYSHOP_MODE;
    }
  }, 60_000);

  it('Simple validates the request and names the field', async () => {
    const base = await boot('simple');
    const r = await fetch(base + '/api/setup/initialize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shop: { name: '' } }) });
    expect(r.status).toBe(400);
    expect((await r.json()).field).toBe('shop.name');
  }, 60_000);
});

describe('Shop Network pairing (WP-05) is Network-only', () => {
  it.each(['simple', 'cloud'])('%s: /api/lan does not exist', async (edition) => {
    const base = await boot(edition);
    expect((await fetch(base + '/api/lan/pair-request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);
    expect((await fetch(base + '/api/lan/terminals')).status).toBe(404);
  }, 60_000);
});

describe('whole-database backup and restore (WP-12) exist only offline', () => {
  it('cloud: /api/shop/data/backups is 404 before any sign-in', async () => {
    const base = await boot('cloud');
    for (const [m, p] of [['GET', '/api/shop/data/backups'], ['POST', '/api/shop/data/backups'], ['POST', '/api/shop/data/backups/restore'], ['GET', '/api/shop/data/backups/status']]) {
      expect((await fetch(base + p, { method: m })).status, `${m} ${p}`).toBe(404);
    }
  }, 60_000);
  it('cloud: every Full Backup & Restore route is 404 before any sign-in', async () => {
    const base = await boot('cloud');
    for (const [m, p] of [['GET', '/api/shop/data/full-backup/history'], ['POST', '/api/shop/data/full-backup/create'], ['POST', '/api/shop/data/full-backup/upload'], ['POST', '/api/shop/data/full-backup/verify'], ['POST', '/api/shop/data/full-backup/preview'], ['POST', '/api/shop/data/full-backup/restore'], ['GET', '/api/shop/data/full-backup/jobs/abc'], ['GET', '/api/shop/data/full-backup/files/x.myshopbackup'], ['GET', '/api/shop/data/full-backup/restores/abc/report']]) {
      expect((await fetch(base + p, { method: m })).status, `${m} ${p}`).toBe(404);
    }
  }, 60_000);
  it('simple: the full backup routes exist (sign-in required)', async () => {
    const base = await boot('simple');
    expect((await fetch(base + '/api/shop/data/full-backup/history')).status).toBe(401);
    expect((await fetch(base + '/api/shop/data/full-backup/restore', { method: 'POST' })).status).toBe(401);
  }, 60_000);
  it('simple: the backup routes exist (sign-in required)', async () => {
    const base = await boot('simple');
    expect((await fetch(base + '/api/shop/data/backups')).status).toBe(401);
  }, 60_000);
});
