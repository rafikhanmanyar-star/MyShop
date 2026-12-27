import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const queries: { sql: string; params: unknown[] }[] = [];
vi.mock('../../services/databaseService.js', () => ({
  getDatabaseService: () => ({
    query: async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return [{ id: 'a1', name: 'Cash on Hand', code: '11101', type: 'Asset', level: 4, is_active: true, parent_account_id: 'g1' }];
    },
  }),
}));
vi.mock('../../services/accountingService.js', () => ({
  getAccountingService: () => ({ getAccountsWithBalances: async () => [{ id: 'a1', balance: 350 }] }),
}));

let server: Server;
let base = '';

beforeAll(async () => {
  const { default: accountingRoutes } = await import('./accounting.js');
  const app = express();
  // Stand-in for tenantMiddleware: role + tenant from headers.
  app.use((req: any, _res, next) => {
    req.user = { role: req.header('x-role') };
    req.tenantId = 'tenant-1';
    next();
  });
  app.use('/api/shop/accounting', accountingRoutes);
  server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop/accounting`;
});

afterAll(() => new Promise((r) => server.close(r)));

describe('GET /accounting/pay-from-accounts', () => {
  it.each(['admin', 'accountant', 'pos_cashier'])('allows %s and returns Asset accounts without balances', async (role) => {
    const res = await fetch(`${base}/pay-from-accounts`, { headers: { 'x-role': role } });
    expect(res.status).toBe(200);
    const rows = await res.json();
    expect(rows[0]).toEqual({ id: 'a1', name: 'Cash on Hand', code: '11101', type: 'Asset', level: 4, is_active: true, parent_account_id: 'g1' });
    expect(rows[0]).not.toHaveProperty('balance');
    const q = queries.at(-1)!;
    expect(q.sql).toMatch(/tenant_id = \$1 AND type = 'Asset'/);
    expect(q.sql).not.toMatch(/balance/i);
    expect(q.params).toEqual(['tenant-1']);
  });

  it('1.2.17: names each account by its configured cash/bank name and keeps the ledger name as chart_name', async () => {
    await fetch(`${base}/pay-from-accounts`, { headers: { 'x-role': 'pos_cashier' } });
    const sql = queries.at(-1)!.sql;
    expect(sql).toMatch(/COALESCE\(NULLIF\(trim\(b\.name\),''\),a\.name\) AS name/);
    expect(sql).toMatch(/a\.name AS chart_name/);
    expect(sql).toMatch(/a\.id,/); // the chart account id (what a sale posts to) is unchanged
    expect(sql).toMatch(/b\.id AS funding_id/);
  });

  it('keeps the full chart (with balances) admin/accountant-only', async () => {
    expect((await fetch(`${base}/accounts`, { headers: { 'x-role': 'pos_cashier' } })).status).toBe(403);
    expect((await fetch(`${base}/accounts`, { headers: { 'x-role': 'accountant' } })).status).toBe(200);
  });

  it('rejects unknown roles', async () => {
    expect((await fetch(`${base}/pay-from-accounts`, { headers: { 'x-role': 'rider' } })).status).toBe(403);
  });
});
