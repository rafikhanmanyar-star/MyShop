import { ensureStorageTimezone, getDatabaseService } from './databaseService.js';
import { COA } from '../constants/accountCodes.js';
import { instantSql } from '../utils/storageTime.js';
import { calendarDayBoundsForTenant, resolveTenantTimezone } from '../utils/shopTimezone.js';
import { CorrectionActivity, correctionActivity, netWithCorrections } from './corrections/reportFilters.js';
import { CorrectionCogs, correctionCogs } from './corrections/cogsReads.js';

/** The selected branch's own stock location: same id, else same code (a Cloud company's MAIN branch and warehouse). Review G-8 / R-2. */
const BRANCH_WH = (col: string) =>
  `${col} = (SELECT w.id FROM shop_warehouses w WHERE w.tenant_id = $1 AND (w.id = $4 OR (w.code = (SELECT b.code FROM shop_branches b WHERE b.tenant_id = $1 AND b.id = $4) AND NOT EXISTS (SELECT 1 FROM shop_branches ob WHERE ob.tenant_id = $1 AND ob.id = w.id AND ob.id <> $4))) ORDER BY (w.id = $4) DESC LIMIT 1)`;

export type HourlyTrendPoint = { hour: number; label: string; revenue: number; orders: number };

export interface DailyReportSummary {
  date: string;
  branchId: string | null;
  posSales: number;
  /** Sum of return documents tied to POS sales (original_sale_id set) */
  posReturns: number;
  /** posSales - posReturns */
  netPosSales: number;
  mobileSales: number;
  /** Sum of return documents tied to mobile orders (original_mobile_order_id set) */
  mobileReturns: number;
  /** mobileSales - mobileReturns */
  netMobileSales: number;
  /** netPosSales + netMobileSales */
  netTotalSales: number;
  inventoryOutQty: number;
  inventoryInQty: number;
  totalExpenses: number;
  /** Procurement supplier settlements for the calendar day (payment_date), tenant-wide (no branch on payments). */
  vendorPaymentsTotal: number;
  newProductsCount: number;
  /** Khata (customer credit) — tenant-wide; not filtered by branch */
  khataDebitTotal: number;
  khataCreditTotal: number;
  khataNetChange: number;
  khataEntryCount: number;
  /** Line margin for the day: POS + mobile sale lines minus same-day return impact (sale − unit cost × qty). */
  netProfitDaily: number;
  /** Sale and return reversals posted this day (WP-17b); present only when there are any. */
  corrections?: CorrectionActivity;
  /**
   * CB-1: correction cost adjustments (bill and return corrections re-costing units already sold) posted this day;
   * present only when there are any. `branch` is what this view's profit subtracts (the branch's attributed share,
   * or the total in the all-branches view); `unallocated` is in no branch, so Σ branches + unallocated = total.
   */
  correctionCogs?: CorrectionCogs;
}

export class DailyReportService {
  async getSummary(tenantId: string, dateStr: string, branchId: string | null): Promise<DailyReportSummary> {
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    const db = getDatabaseService();

    const pos = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(grand_total::numeric), 0)::text AS s
       FROM shop_sales
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
       ${branchId ? 'AND branch_id = $4' : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const posReturns = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(total_return_amount::numeric), 0)::text AS s
       FROM shop_sales_returns
       WHERE tenant_id = $1 AND return_date >= $2::timestamptz AND return_date < $3::timestamptz
       AND original_sale_id IS NOT NULL
       ${branchId ? 'AND branch_id = $4' : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const mobileReturns = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(total_return_amount::numeric), 0)::text AS s
       FROM shop_sales_returns
       WHERE tenant_id = $1 AND return_date >= $2::timestamptz AND return_date < $3::timestamptz
       AND original_mobile_order_id IS NOT NULL
       ${branchId ? 'AND branch_id = $4' : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const mobile = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(grand_total::numeric), 0)::text AS s
       FROM mobile_orders
       WHERE tenant_id = $1 AND delivered_at >= $2::timestamptz AND delivered_at < $3::timestamptz
       AND status = 'Delivered' -- UAT26 CL-N7: a sale once delivered (when the books post it), on its delivery day
       ${branchId ? 'AND branch_id = $4' : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const outQ = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(ABS(quantity)), 0)::text AS s
       FROM shop_inventory_movements
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
       AND quantity < 0
       ${branchId ? `AND ${BRANCH_WH('warehouse_id')}` : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const inQ = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(quantity), 0)::text AS s
       FROM shop_inventory_movements
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
       AND quantity > 0 AND (type = 'Purchase' OR type = 'SaleReturn')
       ${branchId ? `AND ${BRANCH_WH('warehouse_id')}` : ''}`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );

    const exp = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(amount::numeric), 0)::text AS s
       FROM expenses
       WHERE tenant_id = $1 AND expense_date = $2::date
       ${branchId ? 'AND branch_id = $3' : ''}`,
      branchId ? [tenantId, dateStr, branchId] : [tenantId, dateStr]
    );

    // Supplier payments on payment_date + initial cash paid when posting a bill (no supplier_payments row).
    const vendorPay = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(amt), 0)::text AS s
       FROM (
         SELECT sp.amount::numeric AS amt
         FROM supplier_payments sp
         WHERE sp.tenant_id = $1 AND sp.payment_date::date = $2::date
         UNION ALL
         SELECT GREATEST(
           pb.paid_amount::numeric - COALESCE(alloc.paid_via_supplier_payment, 0),
           0
         ) AS amt
         FROM purchase_bills pb
         LEFT JOIN (
           SELECT purchase_bill_id, SUM(amount::numeric) AS paid_via_supplier_payment
           FROM purchase_bill_payments
           WHERE tenant_id = $1
           GROUP BY purchase_bill_id
         ) alloc ON alloc.purchase_bill_id = pb.id
         WHERE pb.tenant_id = $1
           AND COALESCE(pb.is_posted, TRUE) = TRUE
           AND pb.bill_date::date = $2::date
       ) combined`,
      [tenantId, dateStr]
    );

    const prodC = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM shop_products
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
      [tenantId, start, end]
    );

    const khata = await db.query<{ d: string; c: string; n: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'debit' THEN amount::numeric ELSE 0 END), 0)::text AS d,
         COALESCE(SUM(CASE WHEN type = 'credit' THEN amount::numeric ELSE 0 END), 0)::text AS c,
         COUNT(*) FILTER (WHERE correction_status IS DISTINCT FROM 'reversal')::text AS n
       FROM khata_ledger
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
      [tenantId, start, end]
    );

    const posSales = parseFloat(pos[0]?.s || '0') || 0;
    const posReturnsAmt = parseFloat(posReturns[0]?.s || '0') || 0;
    const mobileReturnsAmt = parseFloat(mobileReturns[0]?.s || '0') || 0;
    // WP-17b: without a correction this is exactly today's figure; with one, its effect is added unclamped.
    const corr = await correctionActivity(db, tenantId, start, end, branchId, { timestamptz: true });
    const netPosSales = netWithCorrections(posSales, posReturnsAmt, corr);
    const mobileSales = parseFloat(mobile[0]?.s || '0') || 0;
    const netMobileSales = Math.max(0, mobileSales - mobileReturnsAmt);
    const netTotalSales = netPosSales + netMobileSales;
    const inventoryOutQty = parseFloat(outQ[0]?.s || '0') || 0;
    const inventoryInQty = parseFloat(inQ[0]?.s || '0') || 0;
    const totalExpenses = parseFloat(exp[0]?.s || '0') || 0;
    const vendorPaymentsTotal = parseFloat(vendorPay[0]?.s || '0') || 0;
    const newProductsCount = parseInt(prodC[0]?.c || '0', 10) || 0;
    const khataDebitTotal = parseFloat(khata[0]?.d || '0') || 0;
    const khataCreditTotal = parseFloat(khata[0]?.c || '0') || 0;
    const khataEntryCount = parseInt(khata[0]?.n || '0', 10) || 0;
    const khataNetChange = khataDebitTotal - khataCreditTotal;

    const netProfitDaily = await this.computeNetProfitMargin(tenantId, start, end, branchId);
    const cogsAdj = await correctionCogs(db, tenantId, start, end, branchId);

    return {
      date: dateStr,
      branchId,
      posSales,
      posReturns: posReturnsAmt,
      netPosSales,
      mobileSales,
      mobileReturns: mobileReturnsAmt,
      netMobileSales,
      netTotalSales,
      inventoryOutQty,
      inventoryInQty,
      totalExpenses,
      vendorPaymentsTotal,
      newProductsCount,
      khataDebitTotal,
      khataCreditTotal,
      khataNetChange,
      khataEntryCount,
      netProfitDaily,
      ...(corr.count > 0 ? { corrections: corr } : {}),
      ...(Math.abs(cogsAdj.total) >= 0.005 || Math.abs(cogsAdj.branch) >= 0.005 ? { correctionCogs: cogsAdj } : {}),
    };
  }

  /** Line margin for `[start, end)` — shared by daily summary and range profit totals. */
  private async computeNetProfitMargin(
    tenantId: string,
    start: string,
    end: string,
    branchId: string | null
  ): Promise<number> {
    const db = getDatabaseService();
    const branchFilter = branchId ? 'AND s.branch_id = $4' : '';
    const mobileBranchFilter = branchId ? 'AND mo.branch_id = $4' : '';
    const returnBranchFilter = branchId ? 'AND r.branch_id = $4' : '';
    const params = branchId ? [tenantId, start, end, branchId] : [tenantId, start, end];

    const posLineMargin = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(
          si.subtotal::numeric
          - si.quantity::numeric * COALESCE(
              si.unit_cost_at_sale,
              NULLIF(p.average_cost, 0),
              p.cost_price,
              0
            )::numeric
        ), 0)::text AS s
       FROM shop_sale_items si
       JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
       JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
       WHERE si.tenant_id = $1 AND s.created_at >= $2::timestamptz AND s.created_at < $3::timestamptz
       ${branchFilter}`,
      params
    );

    const mobileLineMargin = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(
          oi.subtotal::numeric
          - oi.quantity::numeric * COALESCE(
              oi.unit_cost_at_sale,
              NULLIF(p.average_cost, 0),
              p.cost_price,
              0
            )::numeric
        ), 0)::text AS s
       FROM mobile_order_items oi
       JOIN mobile_orders mo ON mo.id = oi.order_id AND mo.tenant_id = oi.tenant_id
       JOIN shop_products p ON p.id = oi.product_id AND p.tenant_id = oi.tenant_id
       WHERE oi.tenant_id = $1 AND mo.delivered_at >= $2::timestamptz AND mo.delivered_at < $3::timestamptz
         AND mo.status = 'Delivered'
       ${mobileBranchFilter}`,
      params
    );

    // uat.32: a return takes its refund off the margin and gives back its cost only when the goods went back on the shelf
    // (restock). A return not put back in stock keeps its cost in cost of sales, as the ledger and the COGS report do.
    const returnMarginImpact = await db.query<{ s: string }>(
      `SELECT COALESCE(SUM(
          ri.total_price::numeric
          - (CASE WHEN ri.restock THEN 1 ELSE 0 END) * ri.quantity::numeric * COALESCE(
              CASE
                WHEN ri.sale_line_item_id IS NOT NULL THEN
                  COALESCE(osi.unit_cost_at_sale, NULLIF(pr.average_cost, 0), pr.cost_price, 0)::numeric
                ELSE
                  COALESCE(omi.unit_cost_at_sale, NULLIF(pm.average_cost, 0), pm.cost_price, 0)::numeric
              END,
              0
            )
        ), 0)::text AS s
       FROM shop_sales_return_items ri
       JOIN shop_sales_returns r ON r.id = ri.sales_return_id AND r.tenant_id = ri.tenant_id
       LEFT JOIN shop_sale_items osi ON osi.id = ri.sale_line_item_id AND osi.tenant_id = ri.tenant_id
       LEFT JOIN shop_products pr ON pr.id = osi.product_id AND pr.tenant_id = ri.tenant_id
       LEFT JOIN mobile_order_items omi ON omi.id = ri.mobile_order_line_item_id AND omi.tenant_id = ri.tenant_id
       LEFT JOIN shop_products pm ON pm.id = omi.product_id AND pm.tenant_id = ri.tenant_id
       WHERE ri.tenant_id = $1 AND r.return_date >= $2::timestamptz AND r.return_date < $3::timestamptz
       ${returnBranchFilter}`,
      params
    );

    const posM = parseFloat(posLineMargin[0]?.s || '0') || 0;
    const mobM = parseFloat(mobileLineMargin[0]?.s || '0') || 0;
    const retM = parseFloat(returnMarginImpact[0]?.s || '0') || 0;
    const adjM = await this.cogsAdjustmentTotal(tenantId, start, end, branchId);
    return posM + mobM - retM - adjM;
  }

  /**
   * Correction COGS adjustments posted in `[start, end)` (units already sold re-costed; WP-17). All branches: the
   * total. A branch: its attributed share only (CB-1, cogsAttribution.ts); the rest is reported as unallocated.
   */
  private async cogsAdjustmentTotal(tenantId: string, start: string, end: string, branchId: string | null = null): Promise<number> {
    return (await correctionCogs(getDatabaseService(), tenantId, start, end, branchId)).branch;
  }

  /**
   * Sum of netProfitDaily over calendar dates (YYYY-MM-DD), e.g. last 7 local days from the client.
   */
  async getProfitForDates(
    tenantId: string,
    dates: string[],
    branchId: string | null
  ): Promise<{ days: number; totalProfit: number; avgProfitPerDay: number; onlineSales: number }> {
    const unique = [...new Set(dates.map((d) => d.trim()).filter(Boolean))];
    if (unique.length === 0) {
      return { days: 0, totalProfit: 0, avgProfitPerDay: 0, onlineSales: 0 };
    }
    const summaries = await Promise.all(unique.map((d) => this.getSummary(tenantId, d, branchId)));
    const totalProfit = summaries.reduce((sum, s) => sum + (s.netProfitDaily || 0), 0);
    // uat.28 retest R-3 / review G-2: delivered online orders on their delivery day (the rule of CL-N7), GROSS. The
    // dashboard adds this to the executive summary's net sales, which already take off every return, online ones too.
    const onlineSales = Math.round(summaries.reduce((sum, s) => sum + (s.mobileSales || 0), 0) * 100) / 100;
    return {
      days: unique.length,
      totalProfit,
      avgProfitPerDay: totalProfit / unique.length,
      onlineSales,
    };
  }

  /** Net line margin over a UTC `[start, end)` window (for multi-month dashboard profit). */
  async getProfitForRange(
    tenantId: string,
    startIso: string,
    endIso: string,
    branchId: string | null
  ): Promise<{ days: number; totalProfit: number; avgProfitPerDay: number; stockLosses?: number | null }> {
    const startMs = new Date(startIso).getTime();
    const endMs = new Date(endIso).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return { days: 0, totalProfit: 0, avgProfitPerDay: 0 };
    }
    const totalProfit = await this.computeNetProfitMargin(tenantId, startIso, endIso, branchId);
    const days = Math.max(1, Math.ceil((endMs - startMs) / 86400000));
    // uat.32: posted stock losses less gains (51002 Inventory Shrinkage) in the window, shop-wide, as the Profit & Loss
    // report counts them. The line margin above stays gross profit; screens showing net profit subtract this too.
    const stockLosses = branchId ? null : await this.stockShrinkage(tenantId, startIso, endIso);
    return { days, totalProfit, avgProfitPerDay: totalProfit / days, stockLosses };
  }

  /** Net movement of 51002 Inventory Shrinkage on posted journals dated in `[start, end)`. */
  private async stockShrinkage(tenantId: string, start: string, end: string): Promise<number> {
    const [r] = await getDatabaseService().query<{ s: string }>(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS s
       FROM ledger_entries l
       JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
       JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
       WHERE l.tenant_id = $1 AND a.code = $2 AND j.status = 'Posted' AND j.date >= $3::timestamptz AND j.date < $4::timestamptz`,
      [tenantId, COA.INVENTORY_SHRINKAGE, start, end]
    );
    return Math.round((parseFloat(r?.s || '0') || 0) * 100) / 100;
  }

  async getKhataDetail(tenantId: string, dateStr: string) {
    const db = getDatabaseService();
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    return db.query(
      `SELECT k.id,
              k.created_at::text AS created_at,
              k.type,
              k.amount::numeric AS amount,
              COALESCE(k.note, '') AS note,
              COALESCE(c.name, '') AS customer_name,
              COALESCE(s.sale_number, '') AS sale_number
       FROM khata_ledger k
       LEFT JOIN contacts c ON c.id = k.customer_id AND c.tenant_id = k.tenant_id
       LEFT JOIN shop_sales s ON s.id = k.order_id AND s.tenant_id = k.tenant_id
       WHERE k.tenant_id = $1 AND k.created_at >= $2::timestamptz AND k.created_at < $3::timestamptz
       ORDER BY k.created_at DESC, k.id DESC`,
      [tenantId, start, end]
    );
  }

  async getInventoryOutDetail(tenantId: string, dateStr: string, branchId: string | null) {
    const db = getDatabaseService();
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    return db.query(
      `SELECT m.product_id AS item_id,
              p.name AS item_name,
              p.sku,
              COALESCE(p.unit, 'pcs') AS unit,
              SUM(ABS(m.quantity))::numeric AS total_qty_out
       FROM shop_inventory_movements m
       JOIN shop_products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id
       WHERE m.tenant_id = $1 AND m.created_at >= $2::timestamptz AND m.created_at < $3::timestamptz
         AND m.quantity < 0
         ${branchId ? `AND ${BRANCH_WH('m.warehouse_id')}` : ''}
       GROUP BY m.product_id, p.name, p.sku, p.unit
       ORDER BY total_qty_out DESC, p.name`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );
  }

  async getInventoryInDetail(tenantId: string, dateStr: string, branchId: string | null) {
    const db = getDatabaseService();
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    return db.query(
      `SELECT m.product_id AS item_id,
              p.name AS item_name,
              p.sku,
              COALESCE(p.unit, 'pcs') AS unit,
              SUM(m.quantity)::numeric AS total_qty_in,
              MAX(sv.name) AS supplier
       FROM shop_inventory_movements m
       JOIN shop_products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id
       LEFT JOIN purchase_bills pb ON pb.id = m.reference_id AND pb.tenant_id = m.tenant_id
       LEFT JOIN shop_vendors sv ON sv.id = pb.supplier_id AND sv.tenant_id = m.tenant_id
       WHERE m.tenant_id = $1 AND m.created_at >= $2::timestamptz AND m.created_at < $3::timestamptz
         AND m.quantity > 0 AND (m.type = 'Purchase' OR m.type = 'SaleReturn')
         ${branchId ? `AND ${BRANCH_WH('m.warehouse_id')}` : ''}
       GROUP BY m.product_id, p.name, p.sku, p.unit
       ORDER BY total_qty_in DESC, p.name`,
      branchId ? [tenantId, start, end, branchId] : [tenantId, start, end]
    );
  }

  async getExpensesDetail(tenantId: string, dateStr: string, branchId: string | null) {
    const db = getDatabaseService();
    return db.query(
      `SELECT e.expense_date::text AS date,
              ec.name AS expense_category,
              e.amount::numeric,
              COALESCE(e.description, '') AS notes,
              COALESCE(ba.name, '') AS paid_from_account
       FROM expenses e
       JOIN expense_categories ec ON ec.id = e.category_id AND ec.tenant_id = e.tenant_id
       LEFT JOIN shop_bank_accounts ba ON ba.id = e.payment_account_id AND ba.tenant_id = e.tenant_id
       WHERE e.tenant_id = $1 AND e.expense_date = $2::date
       ${branchId ? 'AND e.branch_id = $3' : ''}
       ORDER BY e.amount DESC, ec.name`,
      branchId ? [tenantId, dateStr, branchId] : [tenantId, dateStr]
    );
  }

  /** POS + mobile revenue by hour (0–23) for one calendar day in the tenant timezone. */
  async getHourlyTrend(
    tenantId: string,
    dateStr: string,
    branchId: string | null
  ): Promise<HourlyTrendPoint[]> {
    const db = getDatabaseService();
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    const tz = await resolveTenantTimezone(tenantId);
    const branchFilter = branchId ? 'AND branch_id = $4' : '';
    const baseParams = branchId ? [tenantId, start, end, branchId, tz] : [tenantId, start, end, tz];
    const tzParam = branchId ? '$5' : '$4';
    // created_at is wall clock in the database's storage zone (UTC in Cloud, the PC's zone on a desktop): anchor it
    // to that zone, then convert to the shop timezone to read the local hour (utils/storageTime.ts).
    await ensureStorageTimezone();
    const hourExpr = `EXTRACT(HOUR FROM (${instantSql('created_at')} AT TIME ZONE ${tzParam}))::int`;

    const pos = await db.query<{ hr: number; revenue: string; orders: string }>(
      `SELECT ${hourExpr} AS hr,
              COALESCE(SUM(grand_total::numeric), 0)::text AS revenue,
              COUNT(*) FILTER (WHERE correction_status IS DISTINCT FROM 'reversal')::text AS orders
       FROM shop_sales
       WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
       ${branchFilter}
       GROUP BY 1`,
      baseParams
    );

    const mobile = await db.query<{ hr: number; revenue: string; orders: string }>(
      `SELECT ${hourExpr.replace('created_at', 'delivered_at')} AS hr,
              COALESCE(SUM(grand_total::numeric), 0)::text AS revenue,
              COUNT(*)::text AS orders
       FROM mobile_orders
       WHERE tenant_id = $1 AND delivered_at >= $2::timestamptz AND delivered_at < $3::timestamptz
         AND status = 'Delivered'
       ${branchFilter}
       GROUP BY 1`,
      baseParams
    );

    const byHour = new Map<number, { revenue: number; orders: number }>();
    for (const row of [...pos, ...mobile]) {
      const hr = Number(row.hr);
      if (!Number.isFinite(hr) || hr < 0 || hr > 23) continue;
      const cur = byHour.get(hr) || { revenue: 0, orders: 0 };
      cur.revenue += parseFloat(row.revenue || '0') || 0;
      cur.orders += parseInt(row.orders || '0', 10) || 0;
      byHour.set(hr, cur);
    }

    const formatHour = (h: number) => {
      if (h === 0) return '12 AM';
      if (h < 12) return `${h} AM`;
      if (h === 12) return '12 PM';
      return `${h - 12} PM`;
    };

    return Array.from({ length: 24 }, (_, hour) => {
      const row = byHour.get(hour) || { revenue: 0, orders: 0 };
      return {
        hour,
        label: formatHour(hour),
        revenue: Math.round(row.revenue * 100) / 100,
        orders: row.orders,
      };
    });
  }

  async getProductsCreated(tenantId: string, dateStr: string) {
    const db = getDatabaseService();
    const { start, end } = await calendarDayBoundsForTenant(tenantId, dateStr);
    return db.query(
      `SELECT p.sku,
              p.name AS product_name,
              COALESCE(c.name, '') AS category,
              COALESCE(u.name, '') AS created_by,
              p.created_at::text AS created_at
       FROM shop_products p
       LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
       LEFT JOIN users u ON u.id = p.created_by AND u.tenant_id = p.tenant_id
       WHERE p.tenant_id = $1 AND p.created_at >= $2::timestamptz AND p.created_at < $3::timestamptz
       ORDER BY p.created_at DESC, p.name`,
      [tenantId, start, end]
    );
  }
}

let instance: DailyReportService | null = null;
export function getDailyReportService(): DailyReportService {
  if (!instance) instance = new DailyReportService();
  return instance;
}
