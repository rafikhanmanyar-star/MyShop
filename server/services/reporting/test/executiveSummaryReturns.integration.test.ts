/**
 * Executive summary (Dashboard "Sales" tile, Executive Dashboard): net sales are after returns, and a reversed
 * return counts nothing (its negative mirror nets it out), so the figure matches the status bar and Accounting.
 * Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, sell, services, Shop } from '../../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('executive summary nets returns (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('sales 1000 + 500, a return of 300: net sales 1200, refunds 300', async () => {
    const s = await createShop(S.db, 'exec-ret');
    shops.push(s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 60 }]);
    const sale = await sell(S.shop, s, p, 10, 100);
    await sell(S.shop, s, p, 5, 100);
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale.id]))[0].id;
    await S.returns.createReturn(s.tenantId, {
      originalSaleId: sale.id, returnType: 'PARTIAL', refundMethod: 'CASH',
      // UAT25 triage: a cash refund comes out of an open drawer (UAT F10); the cashier whose shift sold it refunds it.
      items: [{ saleLineItemId: line, quantity: 3 }], userId: s.cashier, userRole: 'pos_cashier',
    });
    const { getReportingAnalyticsService } = await import('../reportingAnalyticsService.js');
    const from = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    const r: any = await getReportingAnalyticsService().getExecutiveSummary({ tenantId: s.tenantId, dateFrom: from, dateTo: tomorrow, status: 'Completed' } as any);
    expect(r.kpis.totalSales).toBe(1500);
    expect(r.kpis.refunds).toBe(300);
    expect(r.kpis.netSales).toBe(1200);
    expect(r.kpis.orders).toBe(2);
  });
});
