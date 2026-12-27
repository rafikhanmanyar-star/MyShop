/**
 * uat.32 review fixes, over the real stock route where the screens use it:
 *  M-1  /inventory/adjust accepts only "Adjustment", or "Transfer" with a destination (a loss cannot be sent as a transfer).
 *  T    the Stock screen's transfer moves both legs at once; batches keep their cost and expiry; nothing doubles or vanishes.
 *  M-2  Executive dashboard "Net profit (est.)": the whole shop takes off 51002; a branch view says "before stock losses".
 * Throwaway database; runs in the edition the process starts with.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;
const LABEL = process.env.MYSHOP_EDITION || 'simple';

describe.skipIf(!url)(`uat.32 review fixes: ${LABEL}`, () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  const shops: Shop[] = [];
  const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
  const post = async (s: Shop, path: string, body: unknown) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s.owner, 'x-test-role': 'admin', 'Idempotency-Key': `t-${randomUUID()}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  /** Everything a stock change can touch, for "nothing changed" checks. */
  const snapshot = async (s: Shop) => (await q(
    `SELECT (SELECT COALESCE(json_agg(json_build_object('w', warehouse_id, 'q', quantity_on_hand::float) ORDER BY warehouse_id), '[]') FROM shop_inventory WHERE tenant_id = $1) inv,
            (SELECT COALESCE(json_agg(json_build_object('w', warehouse_id, 'q', quantity_remaining::float, 'c', cost_price::float, 'e', expiry_date) ORDER BY warehouse_id, cost_price, quantity_remaining), '[]') FROM inventory_batches WHERE tenant_id = $1) batches,
            (SELECT COUNT(*)::int FROM shop_inventory_movements WHERE tenant_id = $1) moves,
            (SELECT COUNT(*)::int FROM journal_entries WHERE tenant_id = $1) journals`, [s.tenantId]))[0];
  const value = async (s: Shop, w: string) => Number((await q(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0) v FROM inventory_batches WHERE tenant_id = $1 AND warehouse_id = $2`, [s.tenantId, w]))[0].v);
  const onHand = async (s: Shop, p: string, w: string) => Number((await q(`SELECT COALESCE(SUM(quantity_on_hand), 0) v FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`, [s.tenantId, p, w]))[0].v);
  const books = async (s: Shop) => ({ inv: await accountNet(S.db, s.tenantId, '11301'), obe: await accountNet(S.db, s.tenantId, '31005'), shrink: await accountNet(S.db, s.tenantId, '51002') });
  const newWarehouse = async (s: Shop, code: string) => (await q(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, $2, $2, TRUE) RETURNING id`, [s.tenantId, code]))[0].id as string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.user = { userId: req.headers['x-test-user'], username: 'u', role: req.headers['x-test-role'] };
      next();
    });
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
  });

  it('M-1: only "Adjustment", or "Transfer" with a destination, is accepted; anything else changes nothing', async () => {
    const s = await createShop(S.db, `uat32m1-${LABEL}`); shops.push(s);
    const p = await s.product('Synthetic Rice', 50);
    expect((await post(s, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, quantity: 10, type: 'Adjustment', reason: 'Found Stock', referenceId: 'a1' })).status).toBe(200);
    const before = await snapshot(s);
    for (const body of [
      { productId: p, warehouseId: s.warehouseId, quantity: -4, type: 'Transfer', reason: 'Damaged Goods' }, // a loss sent as a transfer
      { productId: p, warehouseId: s.warehouseId, quantity: -4, type: 'OUT', reason: 'x' },
      { productId: p, warehouseId: s.warehouseId, quantity: -4, reason: 'x' },
      { productId: p, warehouseId: s.warehouseId, quantity: -4, type: 'Sale', reason: 'x' },
    ]) expect((await post(s, '/inventory/adjust', body)).status).toBe(400);
    expect(await snapshot(s)).toEqual(before);
  });

  it('transfer: the screen\'s request moves both legs; batches keep cost and expiry; value and the books unchanged; a retry moves nothing twice', async () => {
    const s = await createShop(S.db, `uat32tr-${LABEL}`); shops.push(s);
    const p = await s.product('Synthetic Oil', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 4, cost: 40, expiry: '2099-01-31' }]);
    await purchase(S.procurement, s, [{ productId: p, qty: 6, cost: 60, expiry: '2099-06-30' }]);
    const wh2 = await newWarehouse(s, 'WH2');
    const books0 = await books(s);
    const total0 = (await value(s, s.warehouseId)) + (await value(s, wh2));
    // exactly what the Stock screen's Transfer dialog sends now
    const req = { productId: p, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 5, type: 'Transfer', referenceId: 'trf-screen-1', reason: 'Transfer' };
    expect((await post(s, '/inventory/adjust', req)).status).toBe(200);
    expect(await onHand(s, p, s.warehouseId)).toBe(5);
    expect(await onHand(s, p, wh2)).toBe(5);
    const dest = await q(`SELECT quantity_remaining::float q, cost_price::float c, to_char(expiry_date, 'YYYY-MM-DD') e FROM inventory_batches WHERE tenant_id = $1 AND warehouse_id = $2 ORDER BY expiry_date`, [s.tenantId, wh2]);
    expect(dest).toEqual([{ q: 4, c: 40, e: '2099-01-31' }, { q: 1, c: 60, e: '2099-06-30' }]); // FEFO, same cost and expiry
    expect((await value(s, s.warehouseId)) + (await value(s, wh2))).toBeCloseTo(total0, 2);
    expect(await books(s)).toEqual(books0); // one stock account: nothing to post
    const after = await snapshot(s);
    expect((await post(s, '/inventory/adjust', req)).status).toBe(200); // double click / retry
    expect(await snapshot(s)).toEqual(after);
    expect((await post(s, '/inventory/adjust', { ...req, quantity: 2 })).status).toBe(400); // same reference, other content
    // refusals change nothing
    for (const bad of [
      { ...req, referenceId: 'r2', destinationWarehouseId: s.warehouseId },
      { ...req, referenceId: 'r3', destinationWarehouseId: 'no-such-warehouse' },
      { ...req, referenceId: 'r4', quantity: 0 },
      { ...req, referenceId: 'r5', quantity: -1 },
      { ...req, referenceId: 'r6', quantity: 6 }, // the source holds 5
      { ...req, referenceId: 'r7', destinationWarehouseId: undefined },
    ]) {
      const r = await post(s, '/inventory/adjust', bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(typeof r.body?.error).toBe('string');
    }
    expect(await snapshot(s)).toEqual(after);
    // the units are sellable at the destination: on hand equals its batches
    const [d] = await q(`SELECT i.quantity_on_hand::float oh, (SELECT SUM(quantity_remaining)::float FROM inventory_batches b WHERE b.tenant_id = i.tenant_id AND b.product_id = i.product_id AND b.warehouse_id = i.warehouse_id) b FROM shop_inventory i WHERE i.tenant_id = $1 AND i.product_id = $2 AND i.warehouse_id = $3`, [s.tenantId, p, wh2]);
    expect(d).toEqual({ oh: 5, b: 5 });
  });

  it('transfer: unbatched stock moves at the item cost; units already at a destination without batches get an opening batch first', async () => {
    const s = await createShop(S.db, `uat32tu-${LABEL}`); shops.push(s);
    const p = await s.product('Synthetic Soap', 30);
    const wh2 = await newWarehouse(s, 'WH2');
    await post(s, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, quantity: 8, type: 'Adjustment', reason: 'Found Stock', referenceId: 'u1' });
    const books0 = await books(s);
    expect((await post(s, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 3, type: 'Transfer', referenceId: 'u-t1' })).status).toBe(200);
    expect([await onHand(s, p, s.warehouseId), await onHand(s, p, wh2)]).toEqual([5, 3]);
    expect(await books(s)).toEqual(books0);
    // a batched source into a destination that holds unbatched units
    const p2 = await s.product('Synthetic Tea', 20);
    await post(s, '/inventory/adjust', { productId: p2, warehouseId: wh2, quantity: 2, type: 'Adjustment', reason: 'Found Stock', referenceId: 'u2' });
    await purchase(S.procurement, s, [{ productId: p2, qty: 5, cost: 25 }], { warehouseId: s.warehouseId });
    expect((await post(s, '/inventory/adjust', { productId: p2, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 3, type: 'Transfer', referenceId: 'u-t2' })).status).toBe(200);
    const [d] = await q(`SELECT i.quantity_on_hand::float oh, (SELECT SUM(quantity_remaining)::float FROM inventory_batches b WHERE b.tenant_id = i.tenant_id AND b.product_id = i.product_id AND b.warehouse_id = i.warehouse_id) b FROM shop_inventory i WHERE i.tenant_id = $1 AND i.product_id = $2 AND i.warehouse_id = $3`, [s.tenantId, p2, wh2]);
    expect(d).toEqual({ oh: 5, b: 5 });
  });

  it('T-1: an item with no cost moved into a warehouse that holds batches is sellable there; nothing posted; quantity and value unchanged', async () => {
    const s = await createShop(S.db, `uat32t1-${LABEL}`); shops.push(s);
    const p = await s.product('Synthetic Salt', 0);
    await q(`UPDATE shop_products SET cost_price = 0, average_cost = 0 WHERE id = $1`, [p]);
    await post(s, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, quantity: 5, type: 'Adjustment', reason: 'Found Stock', referenceId: 't1a' }); // unbatched, no cost
    const wh2 = await newWarehouse(s, 'WH2');
    await purchase(S.procurement, s, [{ productId: p, qty: 3, cost: 10 }], { warehouseId: wh2 }); // WH2 holds batches
    await q(`UPDATE shop_products SET cost_price = 0, average_cost = 0 WHERE id = $1`, [p]); // the cost is unknown again
    const books0 = await books(s);
    const value0 = (await value(s, s.warehouseId)) + (await value(s, wh2));
    expect((await post(s, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 2, type: 'Transfer', referenceId: 't1-trf' })).status).toBe(200);
    expect([await onHand(s, p, s.warehouseId), await onHand(s, p, wh2)]).toEqual([3, 5]); // total 8 kept
    const { getSellableQuantityForWarehouse } = await import('../inventoryBatchService.js');
    expect(Number(await getSellableQuantityForWarehouse(S.db, s.tenantId, p, wh2))).toBe(5); // all 5 sellable at WH2
    expect((await value(s, s.warehouseId)) + (await value(s, wh2))).toBeCloseTo(value0, 2);
    expect(await books(s)).toEqual(books0);
    expect((await post(s, '/inventory/adjust', { productId: p, warehouseId: wh2, destinationWarehouseId: s.warehouseId, quantity: 5, type: 'Transfer', referenceId: 't1-back' })).status).toBe(200); // and movable again
    expect([await onHand(s, p, s.warehouseId), await onHand(s, p, wh2)]).toEqual([8, 0]);
  });

  it('M-2: the whole shop\'s "Net profit (est.)" takes off 51002 for the same dates; a branch view does not and says so', async () => {
    const s = await createShop(S.db, `uat32m2-${LABEL}`); shops.push(s);
    const p = await s.product('Synthetic Ghee', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 50 }]);
    await sell(S.shop, s, p, 4, 100); // net sales 400, cost 200
    await S.shop.adjustInventory(s.tenantId, { productId: p, warehouseId: s.warehouseId, quantity: -2, type: 'Adjustment', userId: s.owner, reason: 'Damaged Goods' }); // loss 100
    const { getReportingAnalyticsService } = await import('../reporting/reportingAnalyticsService.js');
    const from = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    const all: any = await getReportingAnalyticsService().getExecutiveSummary({ tenantId: s.tenantId, dateFrom: from, dateTo: to, status: 'Completed' } as any);
    expect(all.kpis.stockLosses).toBeCloseTo(100, 2);
    expect(all.kpis.netProfit).toBeCloseTo(400 - all.kpis.taxes - 200 - all.kpis.expenses - 100, 2);
    const branch = (await q(`SELECT branch_id FROM shop_sales WHERE tenant_id = $1 AND branch_id IS NOT NULL LIMIT 1`, [s.tenantId]))[0]?.branch_id ?? 'some-branch';
    const one: any = await getReportingAnalyticsService().getExecutiveSummary({ tenantId: s.tenantId, dateFrom: from, dateTo: to, status: 'Completed', branchId: branch } as any);
    expect(one.kpis.stockLosses).toBeNull();
    const src = (await import('node:fs')).readFileSync(new URL('../../../client/src/components/reports/executive-dashboard/ExecutiveDashboardPanel.tsx', import.meta.url), 'utf8');
    expect(src).toContain("'Net profit (est., before stock losses)'");
  });
});
