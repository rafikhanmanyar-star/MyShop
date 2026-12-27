import { describe, expect, it, vi } from 'vitest';

type Call = { sql: string; params: unknown[] };
const calls: Call[] = [];
let orphanWarehouse: { id: string } | null = null;

const client = {
  query: async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    if (/FROM shop_warehouses w/.test(sql)) return orphanWarehouse ? [orphanWarehouse] : [];
    if (/INSERT INTO shop_branches/.test(sql)) return [{ id: params[params.length - 1] }];
    return [];
  },
};

vi.mock('./databaseService.js', () => ({
  getDatabaseService: () => ({ transaction: async (fn: (c: typeof client) => unknown) => fn(client), query: async () => [] }),
}));
vi.mock('./mobileOrderBranchRouting.js', () => ({ invalidateBranchGeoCache: () => undefined }));

const { ShopService } = await import('./shopService.js');

describe('createBranch — default branch provisioning', () => {
  it('adopts an existing un-owned warehouse with the same code instead of failing on (tenant_id, code)', async () => {
    calls.length = 0;
    orphanWarehouse = { id: 'wh-main' };
    const id = await new ShopService().createBranch('t1', { name: 'Main Store', code: 'MAIN' });
    expect(id).toBe('wh-main');
    expect(calls.some((c) => /INSERT INTO shop_warehouses/.test(c.sql))).toBe(false);
    const terminal = calls.find((c) => /INSERT INTO shop_terminals/.test(c.sql));
    expect(terminal?.params).toEqual(['t1', 'wh-main', 'T-MAIN-01']);
  });

  it('creates the branch warehouse as before when no warehouse has the code', async () => {
    calls.length = 0;
    orphanWarehouse = null;
    const id = await new ShopService().createBranch('t1', { name: 'Main Store', code: 'MAIN' });
    expect(typeof id).toBe('string');
    const wh = calls.find((c) => /INSERT INTO shop_warehouses/.test(c.sql));
    expect(wh?.params.slice(0, 4)).toEqual([id, 't1', 'Main Store', 'MAIN']);
  });
});
