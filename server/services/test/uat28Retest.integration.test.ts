/**
 * uat.28 retest round (candidate uat.29): R-2 stock reports for a Cloud branch, R-3 delivered online orders in the
 * dashboard's sales. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;
const WIDE = { dateFrom: '2000-01-01', dateTo: '2099-12-31' };

describe.skipIf(!url)('uat.28 retest corrections', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    s = await createShop(S.db, 'uat28r');
  });
  afterAll(async () => { await dropShop(S.db, s); });

  it('R-2: a Cloud shop\'s branch (its warehouse made with its own id and the branch code) runs the stock reports; a branch without a stock location is refused in plain words', async () => {
    // As Cloud company setup leaves it: branch MAIN and a warehouse with code MAIN but another id (the kit shop's warehouse).
    const main = `${s.tenantId}-main`;
    const other = `${s.tenantId}-b2`;
    await q(`INSERT INTO shop_branches (id, tenant_id, name, code, is_active) VALUES ($1, $3, 'Main branch', 'MAIN', TRUE), ($2, $3, 'Second', 'B2', TRUE)`, [main, other, s.tenantId]);
    const [p] = await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price, reorder_point) VALUES ($1, 'Synthetic Rice', 'R2-RICE', 100, 60, 10) RETURNING id`, [s.tenantId]);
    await q(`INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, created_at) VALUES ($1, $2, $3, 2, NOW() - interval '2 days')`, [s.tenantId, p.id, s.warehouseId]);
    const reports = await import('../reporting/reportQueryRunner.js');
    const run = (slug: string, branchId: string | null) => reports.runReportDataQuery('inventory', slug, { tenantId: s.tenantId, ...WIDE, branchId, limit: 500, offset: 0 });
    for (const slug of ['low-stock', 'inventory-valuation', 'negative-stock', 'dead-stock', 'reorder-suggestions', 'warehouse-stock']) {
      const r: any = await run(slug, main);
      expect(r.notes?.[0]).toMatch(/^Selected branch warehouse/);
    }
    const low: any = await run('low-stock', main);
    expect(low.rows.map((r: any[]) => r[0])).toContain('R2-RICE');
    const err: any = await run('low-stock', other).then(() => null, (e) => e);
    expect(err?.code).toBe('NO_BRANCH_WAREHOUSE');
    expect(err.statusCode).toBe(409);
    expect(err.message).toMatch(/This branch has no stock location of its own/);
  });

  it('R-3 / review G-2: dashboard sales (net sales + gross delivered online) count online returns once and agree with the daily report', async () => {
    const mc = `${s.tenantId}-mc`;
    await q(`INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ($1, $2, 'Synthetic Buyer', '03000000028', 'MOBILE')`, [mc, s.tenantId]);
    await q(`INSERT INTO mobile_customers (id, tenant_id, phone, name) VALUES ($1, $2, '03000000028', 'Synthetic Buyer')`, [mc, s.tenantId]);
    const { tenantTodayYmd } = await import('../../utils/shopTimezone.js');
    const { DailyReportService } = await import('../dailyReportService.js');
    const { getReportingAnalyticsService } = await import('../reporting/reportingAnalyticsService.js');
    const today = await tenantTodayYmd(s.tenantId);
    const dashboardSales = async () => {
      const exec: any = await getReportingAnalyticsService().getExecutiveSummary({ tenantId: s.tenantId, dateFrom: today, dateTo: today } as any);
      const p = await new DailyReportService().getProfitForDates(s.tenantId, [today], null);
      return Number(exec.kpis.netSales) + p.onlineSales;
    };
    const base = await dashboardSales();
    const order = async (n: string, status: string, total: number, delivered: boolean) => (await q(
      `INSERT INTO mobile_orders (tenant_id, customer_id, order_number, status, subtotal, grand_total, payment_method, created_at, delivered_at)
       VALUES ($1, $2, $3, $4, $5, $5, 'COD', NOW() - interval '30 minutes', ${delivered ? 'NOW()' : 'NULL'}) RETURNING id`, [s.tenantId, mc, n, status, total]))[0].id;
    const ret = (n: string, orderId: string, amount: number, type: string) => q(
      `INSERT INTO shop_sales_returns (tenant_id, return_number, original_mobile_order_id, mobile_customer_id, return_type, refund_method, total_return_amount)
       VALUES ($1, $2, $3, $4, $5, 'CASH', $6)`, [s.tenantId, n, orderId, mc, type, amount]);
    const full = await order('MO-UAT28-1', 'Delivered', 610, true);
    const part = await order('MO-UAT28-2', 'Delivered', 1000, true);
    await order('MO-UAT28-3', 'Pending', 500, false);
    expect(await dashboardSales()).toBe(base + 1610);
    await ret('RET-UAT28-1', full, 610, 'FULL'); // delivered and fully returned the same day
    await ret('RET-UAT28-2', part, 300, 'PARTIAL');
    expect(await dashboardSales()).toBe(base + 700);
    const r = await new DailyReportService().getProfitForDates(s.tenantId, [today], null);
    expect(r.onlineSales).toBe(1610); // gross: returns are taken off once, in net sales
    const day = await new DailyReportService().getSummary(s.tenantId, today, null);
    expect(day.netMobileSales).toBe(700);
    expect((await new DailyReportService().getProfitForDates(s.tenantId, [], null)).onlineSales).toBe(0);
  });

  it('uat.29 G-8 / H-4: a Cloud branch sells from its own warehouse, found by code, never from another branch\'s', async () => {
    const k = await createShop(S.db, 'uat29g8');
    try {
      // as Cloud setup leaves it: branch MAIN, warehouse "Main Store" with code MAIN and another id; a second branch B2 with
      // its own warehouse (same id), named so that it sorts first, which is where the old lookup sold from
      const main = `${k.tenantId}-main`, b2 = `${k.tenantId}-b2`, b3 = `${k.tenantId}-b3`;
      await q(`INSERT INTO shop_branches (id, tenant_id, name, code, is_active) VALUES ($1, $4, 'Main', 'MAIN', TRUE), ($2, $4, 'Second', 'B2', TRUE), ($3, $4, 'Third', 'B3', TRUE)`, [main, b2, b3, k.tenantId]);
      const rice = await k.product('Synthetic Rice', 100);
      await purchase(S.procurement, k, [{ productId: rice, qty: 10, cost: 100 }]); // into Main Store, while it is the only location
      await q(`INSERT INTO shop_warehouses (id, tenant_id, name, code, is_active) VALUES ($1, $2, 'A second store', 'B3', TRUE)`, [b2, k.tenantId]);
      await q(`INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand) VALUES ($1, $2, $3, 10)`, [k.tenantId, rice, b2]);
      const qty = async (wh: string) => Number((await q(`SELECT quantity_on_hand q FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3`, [k.tenantId, rice, wh]))[0]?.q ?? 0);
      const { branchWarehouseId } = await import('../inventoryBatchService.js');
      expect(await branchWarehouseId(S.db, k.tenantId, main)).toBe(k.warehouseId); // by code
      expect(await branchWarehouseId(S.db, k.tenantId, b2)).toBe(b2); // by id
      // H-4: B3's code is on the warehouse that is branch B2's own, so B3 has no stock location of its own
      expect(await branchWarehouseId(S.db, k.tenantId, b3)).toBeNull();
      const { ensureOpenShift } = await import('../corrections/test/saleKit.js');
      await ensureOpenShift(null, k, k.cashier);
      await S.shop.createSale(k.tenantId, {
        userRole: 'pos_cashier', saleNumber: `SALE-G8-${Date.now()}`, userId: k.cashier, customerId: null, branchId: main,
        subtotal: 300, taxTotal: 0, discountTotal: 0, grandTotal: 300, totalPaid: 300, changeDue: 0, paymentMethod: 'Cash',
        paymentDetails: [{ method: 'Cash', amount: 300, bankAccountId: k.cashId }],
        items: [{ productId: rice, quantity: 2, unitPrice: 150, taxAmount: 0, discountAmount: 0, subtotal: 300 }],
      } as any);
      expect(await qty(k.warehouseId)).toBe(8); // the MAIN branch's own stock
      expect(await qty(b2)).toBe(10); // the other branch untouched
      // an online order for the MAIN branch is fulfilled from the same warehouse
      const { getWarehouseIdForMobileOrder } = await import('../mobileOrderBranchRouting.js');
      await q(`INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ($1, $2, 'Synthetic Buyer', '03000000039', 'MOBILE')`, [`${k.tenantId}-mc`, k.tenantId]);
      await q(`INSERT INTO mobile_customers (id, tenant_id, phone, name) VALUES ($1, $2, '03000000039', 'Synthetic Buyer')`, [`${k.tenantId}-mc`, k.tenantId]);
      const [o] = await q(`INSERT INTO mobile_orders (tenant_id, customer_id, order_number, status, subtotal, grand_total, payment_method, branch_id)
        VALUES ($1, $2, 'MO-G8-1', 'Pending', 150, 150, 'COD', $3) RETURNING id`, [k.tenantId, `${k.tenantId}-mc`, main]);
      expect(await getWarehouseIdForMobileOrder(S.db, k.tenantId, o.id)).toBe(k.warehouseId);
    } finally {
      await dropShop(S.db, k);
    }
  });

  it('uat.29 R-3: POS cash, POS khata and a delivered online order count once in dashboard sales, the daily report, gross profit and the books; pending, cancelled and a repeated delivery count nothing', async () => {
    const k = await createShop(S.db, 'uat29r3');
    try {
      const rice = await k.product('Synthetic Rice', 100);
      await purchase(S.procurement, k, [{ productId: rice, qty: 30, cost: 100 }]);
      const mc = `${k.tenantId}-mc`;
      await q(`INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ($1, $2, 'Synthetic Buyer', '03000000029', 'MOBILE')`, [mc, k.tenantId]);
      await q(`INSERT INTO mobile_customers (id, tenant_id, phone, name) VALUES ($1, $2, '03000000029', 'Synthetic Buyer')`, [mc, k.tenantId]);
      await q(`INSERT INTO riders (id, tenant_id, name, phone_number, status) VALUES ($1, $2, 'r1', '03000000291', 'BUSY')`, [`${k.tenantId}-r1`, k.tenantId]);
      const { tenantTodayYmd } = await import('../../utils/shopTimezone.js');
      const { DailyReportService } = await import('../dailyReportService.js');
      const { getReportingAnalyticsService } = await import('../reporting/reportingAnalyticsService.js');
      const riders = (await import('../riderDeliveryService.js')).getRiderDeliveryService();
      const today = await tenantTodayYmd(k.tenantId);
      const figures = async () => {
        const exec: any = await getReportingAnalyticsService().getExecutiveSummary({ tenantId: k.tenantId, dateFrom: today, dateTo: today } as any);
        const p = await new DailyReportService().getProfitForDates(k.tenantId, [today], null);
        const day = await new DailyReportService().getSummary(k.tenantId, today, null);
        return {
          dashboard: Number(exec.kpis.netSales) + p.onlineSales, // KpiRow: net sales + delivered online
          daily: day.netTotalSales,
          books: -(await accountNet(S.db, k.tenantId, '41001')), // Retail Sales, credited by POS and by delivery
          profit: p.totalProfit,
        };
      };
      const before = await figures();
      await sell(S.shop, k, rice, 2, 150, 'Cash'); // 300
      await sell(S.shop, k, rice, 3, 150, 'Khata', k.customerId); // 450 on khata
      // an online order out for delivery (as placeOrder and the rider's pick leave it): 4 x 150 = 600 COD
      const order = async (n: string, status: string) => {
        const id = `${k.tenantId}-${n}`;
        await q(`INSERT INTO mobile_orders (id, tenant_id, customer_id, order_number, status, subtotal, grand_total, payment_method)
          VALUES ($1, $2, $3, $4, $5, 600, 600, 'COD')`, [id, k.tenantId, mc, n, status]);
        await q(`INSERT INTO mobile_order_items (tenant_id, order_id, product_id, product_name, product_sku, quantity, unit_price, subtotal)
          SELECT $1, $2, id, name, sku, 4, 150, 600 FROM shop_products WHERE id = $3`, [k.tenantId, id, rice]);
        return id;
      };
      const out = await order('MO-UAT29-1', 'OutForDelivery');
      await q(`UPDATE shop_inventory SET quantity_reserved = COALESCE(quantity_reserved,0) + 4 WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3`, [k.tenantId, rice, k.warehouseId]);
      await q(`INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id) VALUES ($1, $2, $3, 'Reserve', 4, $4)`, [k.tenantId, rice, k.warehouseId, out]);
      await q(`INSERT INTO delivery_orders (tenant_id, order_id, rider_id, status, picked_at, delivery_code) VALUES ($1, $2, $3, 'PICKED', NOW(), '12345678')`, [k.tenantId, out, `${k.tenantId}-r1`]);
      await order('MO-UAT29-2', 'Pending'); // not delivered: not a sale yet
      await order('MO-UAT29-3', 'Cancelled');
      const deliver = () => riders.markDelivered(k.tenantId, `${k.tenantId}-r1`, out, { proofType: 'otp', proofData: '12345678', codCollected: 600 });
      await deliver();
      await deliver().catch(() => undefined); // a repeated delivery posts nothing
      const after = await figures();
      const d = (key: keyof typeof before) => Math.round((after[key] - before[key]) * 100) / 100;
      expect(d('dashboard')).toBe(1350); // 300 cash + 450 khata + 600 delivered online
      expect(d('daily')).toBe(1350);
      expect(d('books')).toBe(1350);
      expect(d('profit')).toBe(1350 - 9 * 100); // nine units sold at cost 100
    } finally {
      await dropShop(S.db, k);
    }
  });
});
