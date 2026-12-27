import { ensureStorageTimezone, getDatabaseService } from '../databaseService.js';
import { calendarDayBoundsIso, resolveTenantTimezone } from '../../utils/shopTimezone.js';
import { localDaySql, storageWallClock } from '../../utils/storageTime.js';
import { getReportingCache, reportingCacheKey, setReportingCache } from './reportingCache.js';
import {
  buildSaleFilterSql,
  buildSaleTailParams,
  executiveSummaryNeedsRawSales,
  strParam,
  type ExecutiveSummaryFilterInput,
} from './executiveSummaryFilters.js';

export interface ExecutiveSummaryRange extends ExecutiveSummaryFilterInput {
  tenantId: string;
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
}

function toUtcStartDay(d: string): string {
  return `${d}T00:00:00.000Z`;
}

function addDaysUtc(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export class ReportingAnalyticsService {
  async getExecutiveSummary(input: ExecutiveSummaryRange) {
    const db = getDatabaseService();
    const branchKey = strParam(input.branchId);
    const filters: ExecutiveSummaryFilterInput = {
      warehouseId: input.warehouseId,
      customerId: input.customerId,
      supplierId: input.supplierId,
      categoryId: input.categoryId,
      brandId: input.brandId,
      productId: input.productId,
      userId: input.userId,
      paymentMethod: input.paymentMethod,
      status: input.status,
      search: input.search,
    };
    const tailParams = buildSaleTailParams(filters);
    const branchParam = branchKey;
    const isPg = db.getType() === 'postgres';
    // WP-17b: the shop's own days, as the database's stored wall clock (utils/storageTime.ts).
    await ensureStorageTimezone();
    const shopTz = await resolveTenantTimezone(input.tenantId);
    const engine = isPg ? 'postgres' : 'sqlite';
    const start = storageWallClock(calendarDayBoundsIso(shopTz, input.dateFrom).start, engine);
    const endExclusive = storageWallClock(calendarDayBoundsIso(shopTz, addDaysUtc(input.dateTo, 1)).start, engine);
    const branchClause = (branchColumn: string) =>
      isPg
        ? `AND (($4::text = '') OR (${branchColumn}::text = $4::text))`
        : `AND (($4 = '') OR (CAST(${branchColumn} AS TEXT) = $4))`;

    const saleExtra = buildSaleFilterSql(isPg).sql;
    const saleBaseParams = [input.tenantId, start, endExclusive, branchParam, ...tailParams];

    let orders=0,grossRevenue=0,discounts=0,taxes=0;
    {
      const saleRows = await db.query(
        `SELECT
           COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
           COALESCE(SUM(s.grand_total), 0) AS gross_revenue,
           COALESCE(SUM(s.discount_total), 0) AS discounts,
           COALESCE(SUM(s.tax_total), 0) AS taxes
         FROM shop_sales s
         WHERE s.tenant_id = $1
           AND s.created_at >= $2
           AND s.created_at < $3
           ${branchClause('s.branch_id')}
           ${saleExtra}`,
        saleBaseParams
      );
      const r = saleRows[0] || {};
      orders = Number(r.orders ?? 0);
      grossRevenue = Number(r.gross_revenue ?? 0);
      discounts = Number(r.discounts ?? 0);
      taxes = Number(r.taxes ?? 0);
    }

    const supplierParam = strParam(input.supplierId);
    const expRows = await db.query(
      isPg
        ? `SELECT COALESCE(SUM(e.amount), 0) AS expenses
           FROM expenses e
           WHERE e.tenant_id = $1
             AND e.expense_date >= $2
             AND e.expense_date <= $3
             AND (($4::text = '') OR (e.branch_id::text = $4::text))
             AND (($5::text = '') OR (e.vendor_id::text = $5::text))`
        : `SELECT COALESCE(SUM(e.amount), 0) AS expenses
           FROM expenses e
           WHERE e.tenant_id = $1
             AND e.expense_date >= $2
             AND e.expense_date <= $3
             AND (($4 = '') OR (CAST(e.branch_id AS TEXT) = $4))
             AND (($5 = '') OR (CAST(e.vendor_id AS TEXT) = $5))`,
      [input.tenantId, input.dateFrom, input.dateTo, branchParam, supplierParam]
    );
    const expenses = Number(expRows[0]?.expenses ?? 0);

    const topProducts = await db.query(
      `SELECT p.name AS label, COALESCE(SUM(si.subtotal), 0) AS value
       FROM shop_sale_items si
       INNER JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
       INNER JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
       WHERE si.tenant_id = $1
         AND s.created_at >= $2
         AND s.created_at < $3
         ${branchClause('s.branch_id')}
         ${saleExtra}
       GROUP BY p.id, p.name
       ORDER BY value DESC
       LIMIT 8`,
      saleBaseParams
    );

    const topBranches = await db.query(
      `SELECT COALESCE(b.name, 'Unassigned') AS label, COALESCE(SUM(s.grand_total), 0) AS value
       FROM shop_sales s
       LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
       WHERE s.tenant_id = $1
         AND s.created_at >= $2
         AND s.created_at < $3
         ${branchClause('s.branch_id')}
         ${saleExtra}
       GROUP BY b.id, b.name
       ORDER BY value DESC
       LIMIT 8`,
      saleBaseParams
    );

    let revenueTrend: any[];
    if (isPg) {
      revenueTrend = await db.query(
        `SELECT ${localDaySql('s.created_at', shopTz)} AS day_label,
                COALESCE(SUM(s.grand_total), 0) AS amount
         FROM shop_sales s
         WHERE s.tenant_id = $1
           AND s.created_at >= $2
           AND s.created_at < $3
           ${branchClause('s.branch_id')}
           ${saleExtra}
         GROUP BY 1
         ORDER BY 1 ASC`,
        saleBaseParams
      );
    } else {
      revenueTrend = await db.query(
        `SELECT strftime('%Y-%m-%d', s.created_at) AS day_label,
                COALESCE(SUM(s.grand_total), 0) AS amount
         FROM shop_sales s
         WHERE s.tenant_id = $1
           AND s.created_at >= $2
           AND s.created_at < $3
           ${branchClause('s.branch_id')}
           ${saleExtra}
         GROUP BY strftime('%Y-%m-%d', s.created_at)
         ORDER BY day_label ASC`,
        saleBaseParams
      );
    }

    // Returns in the period (a reversed return is netted by its reversal row, as sale reversals are above), so
    // net sales here match the status bar, Accounting and Sales & Returns.
    const refundRows = await db.query(
      `SELECT COALESCE(SUM(r.total_return_amount), 0) AS refunds
       FROM shop_sales_returns r
       WHERE r.tenant_id = $1
         AND r.created_at >= $2
         AND r.created_at < $3
         ${branchClause('r.branch_id')}`,
      [input.tenantId, start, endExclusive, branchParam]
    );
    const refunds = Number(refundRows[0]?.refunds ?? 0);
    // grand_total already reflects discounts. Match lines without multiplying tickets.
    const [basis]=await db.query(`SELECT SUM(si.quantity*si.unit_cost_at_sale) AS cost,
      COUNT(*) FILTER(WHERE si.unit_cost_at_sale IS NULL) AS missing
      FROM shop_sales s LEFT JOIN shop_sale_items si ON si.tenant_id=s.tenant_id AND si.sale_id=s.id
      WHERE s.tenant_id=$1 AND s.created_at >= $2 AND s.created_at < $3
      ${branchClause('s.branch_id')} ${saleExtra}`,saleBaseParams);
    const netSales = grossRevenue - refunds;
    const cost=Number(basis.cost??0);
    const profitAvailable=Number(basis.missing)===0 && refunds===0 && (input.status??'Completed')==='Completed';
    // uat.32 review M-2: for the whole shop the estimate also takes off posted stock losses less gains (51002) for the
    // same dates. A branch view cannot attribute them, so its label says "before stock losses" (stockLosses null).
    let stockLosses: number | null = null;
    if (branchParam === '') {
      const [sl] = await db.query(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS v FROM ledger_entries l
         JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
         JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
         WHERE l.tenant_id = $1 AND a.code = '51002' AND j.status = 'Posted' AND j.date >= $2 AND j.date < $3`,
        [input.tenantId, start, endExclusive]);
      stockLosses = Math.round(Number(sl?.v ?? 0) * 100) / 100;
    }
    const netProfit = profitAvailable?netSales-taxes-cost-expenses-(stockLosses ?? 0):null;
    const aov = orders > 0 ? netSales / orders : 0;
    const grossMarginPct = profitAvailable&&netSales>taxes ? ((netSales-taxes-cost)/(netSales-taxes))*100 : null;

    const payload = {
      kpis: {
        totalSales: grossRevenue,
        lineCost:profitAvailable?cost:null,
        netSales,
        netProfit,
        grossMarginPct,
        discounts,
        taxes,
        expenses,
        stockLosses,
        refunds,
        cashInHand: null as number | null,
        receivables: null as number | null,
        averageOrderValue: aov,
        orders,
      },
      series: {
        topProducts: topProducts.map((r: any) => ({ label: r.label, value: Number(r.value) })),
        topBranches: topBranches.map((r: any) => ({ label: r.label, value: Number(r.value) })),
        revenueTrend: revenueTrend.map((r: any) => ({ day: r.day_label, revenue: Number(r.amount) })),
      },
      generatedAt: new Date().toISOString(),
    };


    return payload;
  }
}

let singleton: ReportingAnalyticsService | null = null;

export function getReportingAnalyticsService(): ReportingAnalyticsService {
  if (!singleton) singleton = new ReportingAnalyticsService();
  return singleton;
}
