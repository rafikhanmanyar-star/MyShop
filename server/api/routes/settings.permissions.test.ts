/**
 * WP-10 server permissions (decisions Q1, Q2, Q5, 10 and the Settings lock fix).
 * Routes run against stub services, so no database is touched.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { calls, stub } = vi.hoisted(() => {
  const calls: string[] = [];
  const stub = (name: string, results: Record<string, unknown> = {}) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async () => {
          calls.push(`${name}.${method}`);
          return method in results ? results[method] : { ok: true };
        },
      }
    );
  return { calls, stub };
});

vi.mock('../../services/shopService.js', () => ({
  getShopService: () =>
    stub('shop', {
      acquireSettingsEditLock: { acquired: true, expiresAt: 'x' },
      heartbeatSettingsEditLock: { ok: true, expiresAt: 'x' },
    }),
}));
vi.mock('../../services/settingsService.js', () => ({
  getSettingsService: () =>
    stub('settings', {
      getShopSettings: { approvals: { expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null }, currency: 'PKR' },
      updateShopSettings: { approvals: { expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null }, currency: 'USD' },
      getSectionLock: { locked: false },
      acquireSectionLock: { acquired: true, acquiredAt: 'a', expiresAt: 'b' },
      heartbeatSectionLock: { ok: true, expiresAt: 'b' },
      getProfile: { name: 'Shop' },
      saveProfile: { name: 'Shop' },
    }),
}));
vi.mock('../../services/accountingService.js', () => ({ getAccountingService: () => stub('accounting') }));
vi.mock('../../services/coaSeedService.js', () => ({ getCoaSeedService: () => stub('coa') }));
vi.mock('../../services/dailyReportService.js', () => ({ getDailyReportService: () => stub('daily') }));
vi.mock('../../services/databaseService.js', () => ({ getDatabaseService: () => stub('db') }));
vi.mock('../../services/dataImportService.js', () => ({ getDataImportService: () => stub('import') }));
vi.mock('../../services/backupService.js', () => ({ getBackupService: () => stub('backup') }));
vi.mock('../../services/riderService.js', () => ({ getRiderService: () => stub('rider') }));
vi.mock('../../services/riderAuthService.js', () => ({ getRiderAuthService: () => stub('riderAuth') }));
vi.mock('../../services/salesReturnService.js', () => ({ getSalesReturnService: () => stub('returns') }));
vi.mock('../../services/offerService.js', () => ({ getOfferService: () => stub('offers') }));
vi.mock('../../services/tenantManagementService.js', () => ({ getTenantManagementService: () => stub('tenants') }));
vi.mock('../../services/recipeService.js', () => ({ getRecipeService: () => stub('recipes') }));
vi.mock('../../services/categories/categoryService.js', () => ({ getCategoryService: () => stub('categories') }));

let server: Server;
let base = '';

beforeAll(async () => {
  process.env.MYSHOP_EDITION = 'network';
  const shop = (await import('./shop.js')).default;
  const data = (await import('./data.js')).default;
  const accounting = (await import('./accounting.js')).default;
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.header('x-role');
    req.user = { role, userId: `u-${role}`, username: role };
    req.userId = `u-${role}`;
    req.tenantId = 'tenant-1';
    next();
  });
  app.use('/api/shop/data', data);
  app.use('/api/shop/accounting', accounting);
  app.use('/api/shop', shop);
  server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
});

afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  calls.length = 0;
});

const send = (method: string, path: string, role: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { 'x-role': role, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

describe('settings writes are owner-only (decision Q5)', () => {
  const ownerWrites: [string, string, unknown?][] = [
    ['POST', '/policies', { taxInclusive: false }],
    ['POST', '/pos-settings', { auto_print_receipt: true }],
    ['POST', '/branding', { primary_color: '#000' }],
    ['PUT', '/settings/approvals', { approvals: { expenses: false } }],
    ['PUT', '/settings/general', { currency: 'usd' }],
    ['PUT', '/settings/profile', { name: 'Shop', currency: 'PKR', timezone: 'Asia/Karachi' }],
  ];
  it.each(['accountant', 'pos_cashier'])('%s gets 403 on every owner write', async (role) => {
    for (const [m, p, b] of ownerWrites) expect((await send(m, p, role, b)).status, `${m} ${p}`).toBe(403);
    expect(calls).toEqual([]);
  });
  it('owner can write', async () => {
    for (const [m, p, b] of ownerWrites) expect((await send(m, p, 'admin', b)).status, `${m} ${p}`).toBe(200);
  });
  it('bank accounts: owner and accountant can edit and deactivate, cashier cannot', async () => {
    for (const role of ['admin', 'accountant']) {
      expect((await send('PUT', '/bank-accounts/b1', role, { name: 'x' })).status).toBe(200);
      expect((await send('DELETE', '/bank-accounts/b1', role)).status).toBe(200);
    }
    expect((await send('PUT', '/bank-accounts/b1', 'pos_cashier', { name: 'x' })).status).toBe(403);
    expect((await send('DELETE', '/bank-accounts/b1', 'pos_cashier')).status).toBe(403);
  });
  it('general settings report the API timezone (export dates)', async () => {
    const body = await (await send('GET', '/settings/general', 'accountant')).json();
    expect(body.serverTimeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
  it('reads are unchanged', async () => {
    for (const role of ['admin', 'accountant', 'pos_cashier']) {
      expect((await send('GET', '/policies', role)).status).toBe(200);
      expect((await send('GET', '/pos-settings', role)).status).toBe(200);
      expect((await send('GET', '/settings/approvals', role)).status).toBe(200);
    }
  });
});

describe('Data import is owner-only (decision Q1)', () => {
  it.each(['skus', 'inventory', 'bills', 'payments'])('/data/import/%s', async (kind) => {
    expect((await send('POST', `/data/import/${kind}`, 'accountant', { rows: [] })).status).toBe(403);
    expect((await send('POST', `/data/import/${kind}`, 'pos_cashier', { rows: [] })).status).toBe(403);
    expect((await send('POST', `/data/import/${kind}`, 'admin', { rows: [] })).status).toBe(200);
  });
  it('accountant keeps backup list and create; restore stays owner-only', async () => {
    expect((await send('GET', '/data/backups', 'accountant')).status).toBe(200);
    expect((await send('POST', '/data/backups', 'accountant')).status).toBe(201);
    expect((await send('POST', '/data/backups/restore', 'accountant', { filename: 'x' })).status).toBe(403);
  });
});

describe('Clear all transactions is unavailable (decision 10)', () => {
  it('returns 409 for the owner and never reaches the service', async () => {
    const res = await send('POST', '/accounting/clear-transactions', 'admin');
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('clear_transactions_unavailable');
    expect(calls.filter((c) => c.includes('clearAllTransactions'))).toEqual([]);
  });
  it('other roles still get 403', async () => {
    expect((await send('POST', '/accounting/clear-transactions', 'accountant')).status).toBe(403);
  });
});

describe('approvals cannot be enabled before enforcement (decision Q2)', () => {
  it.each([{ expenses: true }])('%j → 409', async (a) => {
    const res = await send('PUT', '/settings/approvals', 'admin', { approvals: a });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('approval_not_enforced');
    expect(calls.filter((c) => c === 'settings.updateShopSettings')).toEqual([]);
  });
  it('WP-08: price override and discount limit are accepted now that the POS enforces them', async () => {
    const res = await send('PUT', '/settings/approvals', 'admin', { approvals: { priceOverride: true, discountsAbovePct: 10 } });
    expect(res.status).toBe(200);
  });
  it('WP-17: {"corrections":true} is accepted now that corrections are enforced', async () => {
    const res = await send('PUT', '/settings/approvals', 'admin', { approvals: { corrections: true } });
    expect(res.status).toBe(200);
    expect(calls.filter((c) => c === 'settings.updateShopSettings')).toHaveLength(1);
  });
  it('invalid values → 400', async () => {
    expect((await send('PUT', '/settings/approvals', 'admin', { approvals: { expenses: 'yes' } })).status).toBe(400);
    expect((await send('PUT', '/settings/general', 'admin', { currency: 'rupees' })).status).toBe(400);
  });
});

describe('section locks: readers never lock (lock fix)', () => {
  it('cashier can read the Printers lock but cannot take it', async () => {
    expect((await send('GET', '/settings/locks/printers', 'pos_cashier')).status).toBe(200);
    expect((await send('POST', '/settings/locks/printers', 'pos_cashier', { action: 'acquire' })).status).toBe(403);
    expect(calls.filter((c) => c === 'settings.acquireSectionLock')).toEqual([]);
  });
  it('cashier cannot see owner-only sections; accountant locks Accounting only', async () => {
    expect((await send('GET', '/settings/locks/users', 'pos_cashier')).status).toBe(403);
    expect((await send('POST', '/settings/locks/users', 'accountant', { action: 'acquire' })).status).toBe(403);
    expect((await send('POST', '/settings/locks/accounting', 'accountant', { action: 'acquire' })).status).toBe(200);
  });
  it('owner locks form sections; About, Terminals (WP-05) and Cloud-only sections are not lockable in Network', async () => {
    expect((await send('POST', '/settings/locks/users', 'admin', { action: 'acquire' })).status).toBe(200);
    expect((await send('POST', '/settings/locks/about', 'admin', { action: 'acquire' })).status).toBe(403);
    expect((await send('POST', '/settings/locks/terminals', 'admin', { action: 'acquire' })).status).toBe(403);
    expect((await send('POST', '/settings/locks/mobile', 'admin', { action: 'acquire' })).status).toBe(403);
    expect((await send('GET', '/settings/locks/nope', 'admin')).status).toBe(404);
  });
  it('legacy shop-wide lock: non-owners get a no-op lock that writes nothing', async () => {
    for (const role of ['pos_cashier', 'accountant']) {
      const res = await send('POST', '/settings/edit-lock', role, { action: 'acquire' });
      expect(res.status).toBe(200);
      expect((await res.json()).readOnly).toBe(true);
      expect((await send('POST', '/settings/edit-lock', role, { action: 'heartbeat' })).status).toBe(200);
    }
    expect(calls.filter((c) => c.startsWith('shop.') && c.includes('SettingsEditLock'))).toEqual([]);
    expect((await send('POST', '/settings/edit-lock', 'admin', { action: 'acquire' })).status).toBe(200);
    expect(calls).toContain('shop.acquireSettingsEditLock');
  });
});
