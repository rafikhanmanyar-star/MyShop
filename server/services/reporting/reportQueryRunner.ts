import {fundingNameSql} from '../fundingGuard.js';
import {activityReport} from './receiptScope.js';
import {voidSignalsSql,signalBasis} from './voidSignals.js';
import {validClosing} from '../../shared/validClosing.js';
import {tenderSummary} from './tenderSummary.js';
import {completeReport} from '../../shared/completeReport.js';
import { getShiftService } from '../shiftService.js';
import { getDatabaseService } from '../databaseService.js';
import { REPORT_CATEGORY_LABEL_SQL, REPORT_CATEGORY_SNAPSHOT_JOIN } from '../categories/categorySnapshot.js';
import { findCatalogEntry } from './reportCatalog.js';
import { correctionActivity, correctionsNote } from '../corrections/reportFilters.js';
import { correctionCogsByProduct, unallocatedCogsNote } from '../corrections/cogsReads.js';
import { ensureStorageTimezone } from '../databaseService.js';
import { calendarDayBoundsIso, resolveTenantTimezone, todayYmdInTimezone } from '../../utils/shopTimezone.js';
import { instantSql, localDaySql, storageWallClock } from '../../utils/storageTime.js';
import { stockValueRows } from './stockValue.js';

export type ReportQueryParams = {
  tenantId: string;
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
  reportWarehouse?: string | null;
  hybridBuyer?:boolean;
  limit: number;
  offset: number;
};

export type ReportQueryResult = {
  rowKinds?: ('detail'|'total')[];
  grossProfit?:number;
  accountsByLine?:Record<string,{id:string;code:string;name:string;amount:number}[]>;
  interims?:(import('../../shared/interim.js').Interim|null)[];
  rowRefs?:(string|null)[];
  closingIds?:(string|null)[];
  columns: string[];
  rows: (string | number | null)[][];
  total: number;
  /** Plain-language caveats shown under the table (e.g. approximate category history). */
  notes?: string[];
};

/** WP-20: sale lines from before the category snapshot were backfilled from the product's category at upgrade time. */
export const CATEGORY_BACKFILL_NOTE =
  "Categories for sales recorded before the category-history upgrade are approximate: they show each item's category at the time of the upgrade.";

async function categoryBackfillNotes(
  db: ReturnType<typeof getDatabaseService>,
  tenantId: string,
  start: string,
  endExclusive: string,
  br: string | null
): Promise<string[] | undefined> {
  const rows = await db.query(
    `SELECT 1 AS hit FROM shop_sale_items si
     JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
     WHERE si.tenant_id = $1 AND si.category_snapshot_source = 'backfill' AND s.status = 'Completed'
       AND s.created_at >= $2 AND s.created_at < $3
       AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
     LIMIT 1`,
    [tenantId, start, endExclusive, br]
  );
  return rows.length ? [CATEGORY_BACKFILL_NOTE] : undefined;
}

/** WP-17: sale-line COGS reports add the cost adjustments that bill corrections post (units already sold re-costed). */
export const COGS_ADJUSTMENT_BRANCH_NOTE =
  'Includes the cost adjustments from corrections attributed to this branch: the share of re-costed units its sales consumed.';
export const COGS_ADJUSTMENT_NOTE =
  'Includes cost adjustments from corrected or reversed purchase bills (units already sold re-costed), so the totals agree with the accounts.';

/** Notes of a COGS view with correction adjustments: they are included, and what is not attributed to a branch (CB-1). */
function cogsNotes(adj: Map<string, { unallocated: number }>, branchView: boolean): string[] {
  const unallocated = Math.round([...adj.values()].reduce((t, a) => t + a.unallocated, 0) * 100) / 100;
  const note = unallocatedCogsNote({ unallocated }, branchView);
  return [branchView ? COGS_ADJUSTMENT_BRANCH_NOTE : COGS_ADJUSTMENT_NOTE, ...(note ? [note] : [])];
}

function addDaysUtc(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * The shop-local days [dateFrom, dateTo] as bounds (WP-17b): start of dateFrom and start of the day after dateTo in
 * the shop's zone. `start`/`endExclusive` are the database's stored wall clock for those instants (they compare
 * with `timestamp without time zone` columns, and read as the same instants against `timestamptz` ones);
 * `startIso`/`endIso` are the instants.
 */
export async function rangeBounds(tenantId: string, dateFrom: string, dateTo: string, engine: 'postgres' | 'sqlite') {
  await ensureStorageTimezone();
  const tz = await resolveTenantTimezone(tenantId);
  const startIso = calendarDayBoundsIso(tz, dateFrom).start;
  const endIso = calendarDayBoundsIso(tz, addDaysUtc(dateTo, 1)).start;
  return { tz, startIso, endIso, start: storageWallClock(startIso, engine), endExclusive: storageWallClock(endIso, engine) };
}

function branchParam(branchId?: string | null): string | null {
  const b = branchId?.trim();
  return b || null;
}

function stub(title:string):never {throw Error(title+' is unavailable for this edition')}

async function countRows(db: ReturnType<typeof getDatabaseService>, sql: string, params: any[]): Promise<number> {
  const rows = await db.query(sql, params);
  return Number((rows[0] as any)?.cnt ?? 0);
}

const CORRECTION_NOTE_CATS = /^(sales|customers|multi_branch|cash_shift)$/;

/** Sales-side reports note the sale and return reversals posted in their period (WP-17b §R.6). */
export async function runReportDataQuery(category: string, slug: string, p: ReportQueryParams): Promise<ReportQueryResult> {
  const result = await runReportDataQueryInner(category, slug, p);
  if (!(CORRECTION_NOTE_CATS.test(category) || `${category}/${slug}` === 'financial/income-summary')) return result;
  // The Z and X listings show each shift's stored figures, which a correction never changes.
  if (slug === 'shift-closing-z-report' || slug === 'interim-shift-report-x-report') return result;
  if (getDatabaseService().getType() !== 'postgres') return result;
  const { startIso, endIso } = await rangeBounds(p.tenantId, p.dateFrom, p.dateTo, 'postgres');
  const c = await correctionActivity(getDatabaseService(), p.tenantId, startIso, endIso, branchParam(p.branchId), { timestamptz: true });
  if (!c || c.count === 0) return result;
  return { ...result, notes: [...(result.notes ?? []), correctionsNote(c)] };
}

async function runReportDataQueryInner(
  category: string,
  slug: string,
  p: ReportQueryParams
): Promise<ReportQueryResult> {
  const entry = findCatalogEntry(category, slug);
  if (!entry) {
    return { columns: ['Error'], rows: [['Unknown report']], total: 0 };
  }

  const db = getDatabaseService();
  const { start, endExclusive, tz } = await rangeBounds(p.tenantId, p.dateFrom, p.dateTo, db.getType());
  const br = branchParam(p.branchId);
  const hybridReport=process.env.MYSHOP_HYBRID_ENABLED==='true' && ['simple','network-main'].includes(process.env.MYSHOP_MODE||'');
  const linkBuyer=p.hybridBuyer && ['sales-by-customer','top-customers','customer-purchase-history','customer-retention','customer-lifetime-value','repeat-purchase-analysis'].includes(slug)
    && process.env.MYSHOP_HYBRID_ENABLED==='true' && ['simple','network-main'].includes(process.env.MYSHOP_MODE||'')
    && (await db.query("SELECT to_regclass('hybrid.dispatch') IS NOT NULL AS installed"))[0]?.installed;
  const buyerJoin=linkBuyer?`LEFT JOIN LATERAL (
    SELECT min(o.request->'contact'->>'name') label,min(o.customer::text) buyer
    FROM hybrid.orders o JOIN hybrid.dispatch d USING(tenant,branch,id) JOIN hybrid.mapping m USING(tenant,branch)
    WHERE m.local_tenant=s.tenant_id AND m.local_branch=s.branch_id AND d.stage='invoiced'
    AND d.ticket->>'sale'=s.id::text AND s.payment_method='Hybrid COD' HAVING count(*)=1
  ) h ON true`:'';
  const nameFor=(alias:string)=>`COALESCE(${alias}.name,${linkBuyer?'h.label,':''}CASE WHEN s.payment_method='Hybrid COD' THEN 'Online customer' ELSE 'Walk-in' END)`;
  const lim = Math.min(Math.max(p.limit, 1), 5000);
  const off = Math.max(p.offset, 0);
  const key = `${category}/${slug}`;
  if(db.getType()==='postgres' && category==='inventory' &&
    ['inventory-valuation','warehouse-stock','negative-stock','low-stock','dead-stock','reorder-suggestions'].includes(slug)){
    const {stockPosition}=await import('./stockPosition.js');
    return stockPosition(slug,{...p,limit:lim,offset:off},start,endExclusive);
  }

  {
    switch (key) {
      case 'cash_shift/delivery-activity':
      case 'cash_shift/rider-activity': {
        const {startIso,endIso}=await rangeBounds(p.tenantId,p.dateFrom,p.dateTo,'postgres');
        const {dispatchReport}=await import('./dispatchReport.js');
        return dispatchReport(slug,p,startIso,endIso,tz);
      }
      case 'sales/receipt-register': {
        const data=await db.query(
          `SELECT id,sale_number,payment_method,status,grand_total,correction_status,
             to_char(${instantSql('created_at')} AT TIME ZONE $7, 'YYYY-MM-DD HH24:MI:SS') AS occurred
           FROM shop_sales WHERE tenant_id=$1 AND status IN ('Completed','Refunded')
             AND created_at >= $2 AND created_at < $3 AND ($4::text IS NULL OR branch_id=$4)
           ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6`,
          [p.tenantId,start,endExclusive,br,lim,off,tz]);
        const notes=['Issued POS and Hybrid documents, including signed corrections. Return payouts are separate.'];
        let grossProfit:number|undefined;
        if(!off){
          const {getDailyReportService}=await import('../dailyReportService.js');
          const range=await rangeBounds(p.tenantId,p.dateFrom,p.dateTo,db.getType());
          const margin=await getDailyReportService().getProfitForRange(p.tenantId,range.startIso,range.endIso,br);
          grossProfit=margin.totalProfit;
          notes.unshift('Gross profit after returns and cost corrections · PKR '+margin.totalProfit.toLocaleString('en-PK',{minimumFractionDigits:2,maximumFractionDigits:2}));
        }
        return {grossProfit,rowRefs:data.map((s:any)=>s.id),columns:['Time','Receipt','Channel','Payment','Status','Amount'],total:data.length,notes,
          rows:data.map((v:any)=>[v.occurred,v.sale_number,v.payment_method==='Hybrid COD'?'Hybrid':'Counter',
            v.payment_method,v.correction_status||v.status,Number(v.grand_total)])};
      }
      case 'sales/daily-sales-report':
      case 'sales/sales-trend': {
        const isPg = db.getType() === 'postgres';
        const dayExpr = isPg
          ? localDaySql('s.created_at', tz)
          : `strftime('%Y-%m-%d', s.created_at)`;
        const total = await countRows(
          db,
          `SELECT COUNT(*) AS cnt FROM (
               SELECT 1 FROM shop_sales s
               WHERE s.tenant_id = $1 AND s.status = 'Completed'
                 AND s.created_at >= $2 AND s.created_at < $3
                 AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
               GROUP BY ${dayExpr}
             ) t`,
          [p.tenantId, start, endExclusive, br]
        );
        const data = await db.query(
          `SELECT ${dayExpr} AS day,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS gross,
                  COALESCE(SUM(s.discount_total), 0) AS discounts,
                  COALESCE(SUM(s.tax_total), 0) AS tax
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY 1
           ORDER BY 1 ASC
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Day', 'Orders', 'Invoice value', 'Included discounts', 'Tax'],
          rows: data.map((r: any) => [r.day, Number(r.orders), Number(r.gross), Number(r.discounts), Number(r.tax)]),
          total,
        };
      }
      case 'sales/sales-by-product':
      case 'sales/top-selling-items':
      case 'sales/slow-moving-items': {
        const order = key.endsWith('slow-moving-items') ? 'ASC' : 'DESC';
        const total = await countRows(
          db,
          `SELECT COUNT(*) AS cnt FROM (
               SELECT p.id FROM shop_sale_items si
               JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
               JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
               WHERE si.tenant_id = $1 AND s.status = 'Completed'
                 AND s.created_at >= $2 AND s.created_at < $3
                 AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
               GROUP BY p.id, p.name, p.sku
             ) t`,
          [p.tenantId, start, endExclusive, br]
        );
        const data = await db.query(
          `SELECT p.sku, p.name,
                  COALESCE(SUM(si.quantity), 0) AS qty,
                  COALESCE(SUM(si.subtotal), 0) AS revenue
           FROM shop_sale_items si
           JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
           JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
           WHERE si.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY p.id, p.sku, p.name
           ORDER BY revenue ${order},p.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'Qty', 'Revenue'],
          rows: data.map((r: any) => [r.sku, r.name, Number(r.qty), Number(r.revenue)]),
          total,
        };
      }
      case 'sales/sales-by-category': {
        const total = await countRows(
          db,
          `SELECT COUNT(*) AS cnt FROM (
               SELECT 1 FROM shop_sale_items si
               JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
               JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
               LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
               ${REPORT_CATEGORY_SNAPSHOT_JOIN}
               WHERE si.tenant_id = $1 AND s.status = 'Completed'
                 AND s.created_at >= $2 AND s.created_at < $3
                 AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
               GROUP BY ${REPORT_CATEGORY_LABEL_SQL}
             ) t`,
          [p.tenantId, start, endExclusive, br]
        );
        const data = await db.query(
          `SELECT ${REPORT_CATEGORY_LABEL_SQL} AS category_name,
                  COALESCE(SUM(si.subtotal), 0) AS revenue
           FROM shop_sale_items si
           JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
           JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
           LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
           ${REPORT_CATEGORY_SNAPSHOT_JOIN}
           WHERE si.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY ${REPORT_CATEGORY_LABEL_SQL}
           ORDER BY revenue DESC,1
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Category', 'Revenue'],
          rows: data.map((r: any) => [r.category_name, Number(r.revenue)]),
          total,
          notes: await categoryBackfillNotes(db, p.tenantId, start, endExclusive, br),
        };
      }
      case 'sales/sales-by-brand': {
        {
          const data = await db.query(
            `SELECT COALESCE(b.name, 'Unbranded') AS brand_name, COALESCE(SUM(si.subtotal), 0) AS revenue
             FROM shop_sale_items si
             JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
             JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
             LEFT JOIN shop_brands b ON b.id = p.brand_id AND b.tenant_id = p.tenant_id
             WHERE si.tenant_id = $1 AND s.status = 'Completed'
               AND s.created_at >= $2 AND s.created_at < $3
               AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
             GROUP BY b.id, b.name
           ORDER BY revenue DESC,b.id
             LIMIT $5 OFFSET $6`,
            [p.tenantId, start, endExclusive, br, lim, off]
          );
          return {
            columns: ['Brand', 'Revenue'],
            rows: data.map((r: any) => [r.brand_name, Number(r.revenue)]),
            total: data.length,
          };
        }
      }
      case 'sales/sales-by-customer': {
        const data = await db.query(
          `SELECT ${nameFor('ct')} AS customer_name,
                  COUNT(DISTINCT s.id) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue, CASE WHEN s.payment_method='Hybrid COD' THEN 'Hybrid' ELSE 'Counter' END AS channel
           FROM shop_sales s
           LEFT JOIN contacts ct ON ct.id = s.customer_id AND ct.tenant_id = s.tenant_id
           ${buyerJoin}
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY ct.id,ct.name,(s.payment_method='Hybrid COD')${linkBuyer?',h.buyer,h.label':''}
           ORDER BY revenue DESC,1,ct.id,channel${linkBuyer?',h.buyer':''}
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Customer', 'Orders', 'Revenue',...(hybridReport?['Channel']:[])],
          rows: data.map((r: any) => [r.customer_name, Number(r.orders), Number(r.revenue),...(hybridReport?[r.channel]:[])]),
          total: data.length,
        };
      }
      case 'sales/sales-by-branch': {
        const data = await db.query(
          `SELECT COALESCE(b.name, 'Unassigned') AS branch_name,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue
           FROM shop_sales s
           LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
           GROUP BY b.id, b.name
           ORDER BY revenue DESC,b.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Branch', 'Orders', 'Revenue'],
          rows: data.map((r: any) => [r.branch_name, Number(r.orders), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'sales/sales-by-cashier': {
        const data = await db.query(
          `SELECT CASE WHEN s.payment_method='Hybrid COD' AND s.user_id IS NULL THEN 'Hybrid · Auto-posted' ELSE COALESCE(u.username, s.user_id) END AS cashier,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue, CASE WHEN s.payment_method='Hybrid COD' THEN 'Hybrid' ELSE 'Counter' END AS channel
           FROM shop_sales s
           LEFT JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY s.user_id, u.username, (s.payment_method='Hybrid COD')
           ORDER BY revenue DESC,1,s.user_id,channel
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Cashier', 'Orders', 'Revenue',...(hybridReport?['Channel']:[])],
          rows: data.map((r: any) => [r.cashier, Number(r.orders), Number(r.revenue),...(hybridReport?[r.channel]:[])]),
          total: data.length,
        };
      }
      case 'sales/sales-by-hour': {
        const isPg = db.getType() === 'postgres';
        const hourExpr = isPg
          ? `FLOOR(EXTRACT(HOUR FROM (${instantSql('s.created_at')} AT TIME ZONE '${tz.replace(/'/g,"''")}')))`
          : `CAST(strftime('%H', s.created_at) AS INTEGER)`;
        const data = await db.query(
          `SELECT ${hourExpr} AS hr,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY 1
           ORDER BY 1 ASC`,
          [p.tenantId, start, endExclusive, br]
        );
        return {
          columns: ['Hour ('+tz+')', 'Orders', 'Revenue'],
          rows: data.map((r: any) => [Number(r.hr), Number(r.orders), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'sales/product-mix-analysis': {
        const data = await db.query(
          `WITH cat AS (
             SELECT ${REPORT_CATEGORY_LABEL_SQL} AS category_name,
                    COALESCE(SUM(si.subtotal), 0) AS revenue
             FROM shop_sale_items si
             JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
             JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
             LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
             ${REPORT_CATEGORY_SNAPSHOT_JOIN}
             WHERE si.tenant_id = $1 AND s.status = 'Completed'
               AND s.created_at >= $2 AND s.created_at < $3
               AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
             GROUP BY ${REPORT_CATEGORY_LABEL_SQL}
           ), tot AS (SELECT SUM(revenue) AS t FROM cat)
           SELECT category_name, revenue,
                  CASE WHEN tot.t > 0 THEN ROUND(100.0 * revenue / tot.t, 2) ELSE 0 END AS pct
           FROM cat, tot
           ORDER BY revenue DESC,1
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Category', 'Revenue', 'Mix %'],
          rows: data.map((r: any) => [r.category_name, Number(r.revenue), Number(r.pct)]),
          total: data.length,
          notes: await categoryBackfillNotes(db, p.tenantId, start, endExclusive, br),
        };
      }
      case 'sales/discount-analysis': {
        const isPg = db.getType() === 'postgres';
        const dayExpr = isPg
          ? localDaySql('s.created_at', tz)
          : `strftime('%Y-%m-%d', s.created_at)`;
        const data = await db.query(
          `SELECT ${dayExpr} AS day,
                  s.payment_method,
                  COALESCE(SUM(s.discount_total), 0) AS discounts,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
             AND s.discount_total > 0
           GROUP BY 1, s.payment_method
           ORDER BY 1 ASC, discounts DESC,s.payment_method
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Day', 'Payment', 'Discounts', 'Orders'],
          rows: data.map((r: any) => [r.day, r.payment_method, Number(r.discounts), Number(r.orders)]),
          total: data.length,
        };
      }
      case 'sales/refund-analysis': {
        const data = await db.query(
          `SELECT sr.return_number, CAST(sr.return_date AS TEXT) AS return_date, sr.total_return_amount, sr.refund_method
           FROM shop_sales_returns sr
           WHERE sr.tenant_id = $1
             AND sr.return_date >= $2 AND sr.return_date < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR sr.branch_id = CAST($4 AS TEXT))
           ORDER BY sr.return_date DESC,sr.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Return #', 'Date', 'Amount', 'Method'],
          rows: data.map((r: any) => [r.return_number, String(r.return_date), Number(r.total_return_amount), r.refund_method]),
          total: data.length,
        };
      }
      case 'sales/tax-summary': {
        const data = await db.query(
          `SELECT COALESCE(SUM(s.tax_total), 0) AS tax_total,
                  COALESCE(SUM(s.grand_total), 0) AS gross,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))`,
          [p.tenantId, start, endExclusive, br]
        );
        const r = data[0] as any;
        return {
          columns: ['Tax total', 'Gross sales', 'Orders'],
          rows: [[Number(r.tax_total), Number(r.gross), Number(r.orders)]],
          total: 1,
        };
      }
      case 'sales/payment-method-summary': {
        const args=[p.tenantId,start,endExclusive,br];
        const sales=await db.query(`SELECT grand_total,change_due,payment_method,payment_details,correction_status
          FROM shop_sales WHERE tenant_id=$1 AND status IN ('Completed','Refunded')
          AND created_at>=$2 AND created_at<$3 AND ($4::text IS NULL OR branch_id=$4)`,args);
        const returns=await db.query(`SELECT refund_method,total_return_amount FROM shop_sales_returns
          WHERE tenant_id=$1 AND return_date>=$2 AND return_date<$3 AND ($4::text IS NULL OR branch_id=$4)`,args);
        return tenderSummary(sales,returns);
      }
      case 'inventory/low-stock': {
        const data = await db.query(
          `SELECT p.sku, p.name, w.name AS warehouse,
                  inv.quantity_on_hand AS on_hand,
                  p.reorder_point
           FROM shop_inventory inv
           JOIN shop_products p ON p.id = inv.product_id AND p.tenant_id = inv.tenant_id
           JOIN shop_warehouses w ON w.id = inv.warehouse_id AND w.tenant_id = inv.tenant_id
           WHERE inv.tenant_id = $1
             AND inv.quantity_on_hand < p.reorder_point
           ORDER BY (p.reorder_point - inv.quantity_on_hand) DESC
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'Warehouse', 'On hand', 'Reorder'],
          rows: data.map((r: any) => [r.sku, r.name, r.warehouse, Number(r.on_hand), Number(r.reorder_point)]),
          total: data.length,
        };
      }
      case 'inventory/negative-stock': {
        const data = await db.query(
          `SELECT p.sku, p.name, w.name AS warehouse, inv.quantity_on_hand
           FROM shop_inventory inv
           JOIN shop_products p ON p.id = inv.product_id AND p.tenant_id = inv.tenant_id
           JOIN shop_warehouses w ON w.id = inv.warehouse_id AND w.tenant_id = inv.tenant_id
           WHERE inv.tenant_id = $1 AND inv.quantity_on_hand < 0
           ORDER BY inv.quantity_on_hand ASC
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'Warehouse', 'Qty'],
          rows: data.map((r: any) => [r.sku, r.name, r.warehouse, Number(r.quantity_on_hand)]),
          total: data.length,
        };
      }
      case 'inventory/inventory-valuation': {
        const data = await db.query(
          `SELECT p.sku, p.name, w.name AS warehouse,
                  inv.quantity_on_hand AS qty,
                  p.cost_price,
                  (inv.quantity_on_hand * p.cost_price) AS value
           FROM shop_inventory inv
           JOIN shop_products p ON p.id = inv.product_id AND p.tenant_id = inv.tenant_id
           JOIN shop_warehouses w ON w.id = inv.warehouse_id AND w.tenant_id = inv.tenant_id
           WHERE inv.tenant_id = $1
           ORDER BY value DESC
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'Warehouse', 'Qty', 'Unit cost', 'Value'],
          rows: data.map((r: any) => [r.sku, r.name, r.warehouse, Number(r.qty), Number(r.cost_price), Number(r.value)]),
          total: data.length,
        };
      }
      case 'inventory/stock-ledger': {
        const data = await db.query(
          `SELECT to_char(${instantSql('m.created_at')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') AS at,
                  m.type,p.sku,m.quantity,m.reason,m.unit_cost,w.name AS warehouse,
                  i.quantity_on_hand-COALESCE(SUM(m.quantity) OVER(PARTITION BY m.product_id,m.warehouse_id ORDER BY m.created_at DESC,m.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)
                    -COALESCE((SELECT SUM(x.quantity) FROM shop_inventory_movements x WHERE x.tenant_id=m.tenant_id AND x.warehouse_id=m.warehouse_id AND x.product_id=m.product_id AND x.created_at>=$3),0) AS closing,
                  CASE WHEN m.type IN ('Hybrid pickup','Hybrid return') THEN 'H-'||upper(left(m.reference_id,8))
                       WHEN m.type='Purchase' THEN b.bill_number WHEN m.type='Sale' THEN s.sale_number ELSE m.reference_id END AS document
           FROM shop_inventory_movements m
           JOIN shop_warehouses w ON w.id=m.warehouse_id AND w.tenant_id=m.tenant_id
           LEFT JOIN shop_inventory i ON i.product_id=m.product_id AND i.warehouse_id=m.warehouse_id AND i.tenant_id=m.tenant_id
           LEFT JOIN purchase_bills b ON b.id=m.reference_id AND b.tenant_id=m.tenant_id
           LEFT JOIN shop_sales s ON s.id=m.reference_id AND s.tenant_id=m.tenant_id
           JOIN shop_products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id
           WHERE m.tenant_id = $1
             AND m.created_at >= $2 AND m.created_at < $3
           ORDER BY m.created_at DESC,m.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off,tz]
        );
        return {
          columns: ['At', 'Type', 'SKU', 'Qty', 'Reason','Warehouse','Reference','Unit cost','Before','After'],
          rows: data.map((r: any) => [String(r.at), r.type, r.sku, Number(r.quantity), r.reason ?? '',r.warehouse,r.document,r.unit_cost==null?null:+r.unit_cost,r.closing==null?null:r.closing-r.quantity,r.closing==null?null:+r.closing]),
          total: data.length,
        };
      }
      case 'financial/expense-analysis': {
        const data = await db.query(
          `SELECT CAST(e.expense_date AS TEXT) AS d, ec.name AS category, e.amount, e.payment_method, e.status
           FROM expenses e
           JOIN expense_categories ec ON ec.id = e.category_id AND ec.tenant_id = e.tenant_id
           WHERE e.tenant_id = $1
             AND e.expense_date >= $2 AND e.expense_date <= $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR e.branch_id = CAST($4 AS TEXT))
           ORDER BY e.expense_date DESC,e.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, p.dateFrom, p.dateTo, br, lim, off]
        );
        return {
          columns: ['Date', 'Category', 'Amount', 'Pay method', 'Status'],
          rows: data.map((r: any) => [String(r.d), r.category, Number(r.amount), r.payment_method, r.status]),
          total: data.length,
        };
      }
      case 'multi_branch/branch-comparison':
      case 'multi_branch/consolidated-sales': {
        const data = await db.query(
          `SELECT COALESCE(b.name, 'Unassigned') AS branch_name,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue
           FROM shop_sales s
           LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
           GROUP BY b.id, b.name
           ORDER BY revenue DESC`,
          [p.tenantId, start, endExclusive]
        );
        return {
          columns: ['Branch', 'Orders', 'Revenue'],
          rows: data.map((r: any) => [r.branch_name, Number(r.orders), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'cash_shift/cashier-performance': {
        if(hybridReport)return activityReport(db,[p.tenantId,start,endExclusive,br||null,lim,off],true);
        const sqlSqlite = `SELECT CASE WHEN s.payment_method='Hybrid COD' AND s.user_id IS NULL THEN 'Hybrid · Auto-posted' ELSE COALESCE(u.username, s.user_id) END AS cashier,
                      SUM(CASE WHEN s.status = 'Void' THEN 1 ELSE 0 END) AS voids,
                      SUM(CASE WHEN s.status = 'Completed' AND s.correction_status IS DISTINCT FROM 'reversal' THEN 1 ELSE 0 END) AS completed,
                      COALESCE(SUM(CASE WHEN s.status = 'Completed' THEN s.grand_total ELSE 0 END), 0) AS revenue, CASE WHEN s.payment_method='Hybrid COD' THEN 'Hybrid' ELSE 'Counter' END AS channel
               FROM shop_sales s
               LEFT JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
               WHERE s.tenant_id = $1
                 AND s.created_at >= $2 AND s.created_at < $3
                 AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
               GROUP BY s.user_id, u.username, (s.payment_method='Hybrid COD')
               ORDER BY revenue DESC,1,s.user_id,channel
               LIMIT $5 OFFSET $6`;
        const sqlPg = `SELECT CASE WHEN s.payment_method='Hybrid COD' AND s.user_id IS NULL THEN 'Hybrid · Auto-posted' ELSE COALESCE(u.username, s.user_id) END AS cashier,
                  COUNT(*) FILTER (WHERE s.status = 'Void') AS voids,
                  COUNT(*) FILTER (WHERE s.status = 'Completed' AND s.correction_status IS DISTINCT FROM 'reversal') AS completed,
                  COALESCE(SUM(CASE WHEN s.status = 'Completed' THEN s.grand_total ELSE 0 END), 0) AS revenue, CASE WHEN s.payment_method='Hybrid COD' THEN 'Hybrid' ELSE 'Counter' END AS channel
           FROM shop_sales s
           LEFT JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY s.user_id, u.username, (s.payment_method='Hybrid COD')
           ORDER BY revenue DESC,1,s.user_id,channel
           LIMIT $5 OFFSET $6`;
        const data = await db.query(db.getType() === 'sqlite' ? sqlSqlite : sqlPg, [
          p.tenantId,
          start,
          endExclusive,
          br,
          lim,
          off,
        ]);
        return {
          columns: ['Cashier', 'Voids', 'Completed', 'Revenue',...(hybridReport?['Channel']:[])],
          rows: data.map((r: any) => [r.cashier, Number(r.voids), Number(r.completed), Number(r.revenue),...(hybridReport?[r.channel]:[])]),
          total: data.length,
        };
      }
      case 'multi_branch/consolidated-p-l': {
        const data = await db.query(
          `SELECT COALESCE(b.name, 'Unassigned') AS branch_name,
                  COALESCE(SUM(CASE WHEN s.status = 'Completed' THEN s.grand_total - s.discount_total ELSE 0 END), 0) AS net_sales,
                  COALESCE(SUM(CASE WHEN s.status = 'Void' THEN 1 ELSE 0 END), 0) AS void_count
           FROM shop_sales s
           LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1
             AND s.created_at >= $2 AND s.created_at < $3
           GROUP BY b.id, b.name
           ORDER BY net_sales DESC`,
          [p.tenantId, start, endExclusive]
        );
        return {
          columns: ['Branch', 'Net sales (proxy)', 'Void count'],
          rows: data.map((r: any) => [r.branch_name, Number(r.net_sales), Number(r.void_count)]),
          total: data.length,
        };
      }
      case 'audit/void-transactions': {
        const data = await db.query(
          `SELECT s.sale_number, to_char(${instantSql('s.created_at')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD HH24:MI:SS') AS created_at, s.grand_total, CASE WHEN s.payment_method='Hybrid COD' AND s.user_id IS NULL THEN 'Hybrid · Auto-posted' ELSE COALESCE(u.username, s.user_id) END AS cashier
           FROM shop_sales s
           LEFT JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.status = 'Void'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           ORDER BY s.created_at DESC,s.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Sale #', 'Created', 'Amount', 'Cashier'],
          rows: data.map((r: any) => [r.sale_number, r.created_at, Number(r.grand_total), r.cashier]),
          total: data.length,
        };
      }
      case 'audit/cancelled-invoices': {
        const data = await db.query(
          `SELECT s.sale_number, s.status, to_char(${instantSql('s.created_at')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD HH24:MI:SS') AS created_at, s.grand_total
           FROM shop_sales s
           WHERE s.tenant_id = $1
             AND s.status IN ('Void', 'Refunded')
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           ORDER BY s.created_at DESC,s.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Sale #', 'Status', 'Created', 'Amount'],
          rows: data.map((r: any) => [r.sale_number, r.status, r.created_at, Number(r.grand_total)]),
          total: data.length,
        };
      }
      case 'audit/discount-audit': {
        const data = await db.query(
          `SELECT s.sale_number, to_char(${instantSql('s.created_at')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD HH24:MI:SS') AS created_at, s.discount_total, s.grand_total, s.payment_method
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.discount_total > 0
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           ORDER BY s.discount_total DESC,s.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Sale #', 'Created', 'Discount', 'Grand total', 'Payment'],
          rows: data.map((r: any) => [r.sale_number, r.created_at, Number(r.discount_total), Number(r.grand_total), r.payment_method]),
          total: data.length,
        };
      }
      case 'audit/price-override-audit': {
        const data = await db.query(
          `SELECT s.sale_number, p.sku, si.unit_price, p.retail_price,
                  (si.unit_price - p.retail_price) AS delta
           FROM shop_sale_items si
           JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
           JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
           WHERE si.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
             AND ABS(si.unit_price - p.retail_price) > 0.01
           ORDER BY ABS(si.unit_price - p.retail_price) DESC,si.id
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Sale #', 'SKU', 'Sold at', 'Current retail', 'Delta'],
          rows: data.map((r: any) => [r.sale_number, r.sku, Number(r.unit_price), Number(r.retail_price), Number(r.delta)]),
          total: data.length,
        };
      }
      case 'audit/login-activity':
      case 'audit/failed-transactions': {
        const onlyErrors = key === 'audit/failed-transactions';
        {
          const data = await db.query(
            `SELECT CAST(created_at AS TEXT) AS at, module,
                    CASE WHEN NULLIF(trim(error),'') IS NULL THEN 'Recorded' ELSE 'Failure recorded' END AS message
             FROM system_logs
             WHERE tenant_id = $1
               AND created_at >= $2 AND created_at < $3
               ${onlyErrors ? 'AND error IS NOT NULL AND trim(error) <> \'\'' : ''}
             ORDER BY created_at DESC,id DESC
             LIMIT $4 OFFSET $5`,
            onlyErrors ? [p.tenantId, start, endExclusive, lim, off] : [p.tenantId, start, endExclusive, lim, off]
          );
          return {
            columns: ['At', 'Module', 'Result'],
            notes:[onlyErrors?'Recorded system failures only. Transaction state requires verification.':'System activity only. Login success and identity are not established by these records.'],
            rows: data.map((r: any) => [r.at, r.module, r.message]),
            total: data.length,
          };
        }
      }
      case 'audit/suspicious-activity-detection': {
        const data=await db.query(voidSignalsSql(true)+' LIMIT $5 OFFSET $6',
          [p.tenantId,start,endExclusive,br,lim,off]);
        return {
          columns:['Cashier','Voids','Completed','Note'],
          notes:['Over 5% voids per operator and channel. Denominator includes all tickets in that group.'],
          rows:data.map((r:any)=>[r.cashier,Number(r.voids),Number(r.completed),signalBasis(r,true)]),
          total:data.length,
        };
      }
      case 'audit/role-permission-audit': {
        const data = await db.query(
          `SELECT r.name AS role_name,
                  p.name AS permission_name
           FROM roles r
           JOIN role_permissions rp ON rp.role_id = r.id
           JOIN permissions p ON p.id = rp.permission_id
           ORDER BY r.name, p.name`,
          []
        );
        return {
          columns: ['Role (current)', 'Permission'],
          notes:['Current role mappings only. Date filters do not reconstruct prior permissions.'],
          rows: data.map((r: any) => [r.role_name, r.permission_name]),
          total: data.length,
        };
      }
      case 'audit/deleted-records': {
        const data = await db.query(
          `SELECT name, CAST(deleted_at AS TEXT) AS deleted_at
           FROM categories
           WHERE tenant_id = $1 AND deleted_at >= $2 AND deleted_at < $3
           ORDER BY deleted_at DESC,id
           LIMIT $4 OFFSET $5`,
          [p.tenantId,start,endExclusive,lim,off]
        );
        return {
          columns: ['Category', 'Deleted at'],
          rows: data.map((r: any) => [r.name, String(r.deleted_at)]),
          total: data.length,
        };
      }
      case 'financial/profit-loss':
      case 'financial/balance-sheet':
      case 'financial/cash-flow': {
        const rows = await db.query(
          `SELECT a.id,a.code,a.name,a.type,
             SUM(CASE WHEN j.date<$2 THEN l.debit-l.credit ELSE 0 END) AS opening,
             SUM(CASE WHEN j.date>=$2 THEN l.debit ELSE 0 END) AS dr,
             SUM(CASE WHEN j.date>=$2 THEN l.credit ELSE 0 END) AS cr,
             SUM(l.debit-l.credit) AS closing,
             EXISTS (SELECT FROM shop_bank_accounts b WHERE b.tenant_id=a.tenant_id
                     AND b.chart_account_id=a.id AND lower(b.account_type)='cash') AS cash,
             ${fundingNameSql('a')} AS display_name
           FROM ledger_entries l
           JOIN journal_entries j ON j.id=l.journal_entry_id AND j.tenant_id=l.tenant_id
           JOIN accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
           WHERE l.tenant_id=$1 AND j.status='Posted' AND j.date<$3
           GROUP BY a.id,a.tenant_id,a.code,a.name,a.type ORDER BY a.code,a.id`,
          [p.tenantId,start,endExclusive]);
        const totals={assets:0,liabilities:0,equity:0,income:0,cogs:0,expense:0,earnings:0};
        const money=(cents:number)=>Math.round(cents)/100;
        const activity=rows.some(r=>+r.dr||+r.cr);
        for(const r of rows){
          const position=Math.round(Number(r.closing)*100);
          const movement=Math.round(Number(r.dr)*100)-Math.round(Number(r.cr)*100);
          switch(r.type){
            case 'Asset': totals.assets+=position;break;
            case 'Liability': totals.liabilities-=position;break;
            case 'Equity': totals.equity-=position;break;
            case 'Income': totals.income-=movement;totals.earnings-=position;break;
            case 'Expense':
              if(['51001','EXP-500'].includes(r.code))totals.cogs+=movement;
              else totals.expense+=movement;
              totals.earnings-=position;break;
            default: if(position||movement)throw Error('Unknown account classification');
          }
        }
        const notes=['Shop-wide posted journals · effective accounting date · PKR'];
        if(slug==='cash-flow'){
          const cash=rows.filter(r=>r.cash);
          return {columns:['Code','Linked cash account','Opening','Inflow','Outflow','Closing'],
            rows:cash.map(r=>[r.code,r.display_name??r.name,+r.opening,+r.dr,+r.cr,+r.closing]),total:cash.length,
            notes:[...notes,'Cash accounts only. Transfers between these accounts appear on both sides.']};
        }
        const {assets,liabilities,equity,income,cogs,expense,earnings}=totals;
        const lines:[string,number][]=slug==='profit-loss'?
          (activity?[['Income',income],['Cost of goods sold',cogs],['Gross profit',income-cogs],
          ['Other expenses',expense],['Net profit',income-cogs-expense]]:[]):
          (rows.length?[['Assets',assets],['Liabilities',liabilities],['Posted equity',equity],
          ['Unclosed earnings to date',earnings],['Liabilities and equity',liabilities+equity+earnings]]:[]);
        if(assets!==liabilities+equity+earnings)throw Error('Unbalanced statement');
        // Use the very same posted rows, cutoffs and classification as the summary.
        const accountsByLine:NonNullable<ReportQueryResult['accountsByLine']>={};
        for(const a of rows){
          const pnl=slug==='profit-loss';
          if(pnl&&(a.type!=='Income'&&a.type!=='Expense'||(!+a.dr&&!+a.cr)))continue;
          const cents=pnl?Math.round(+a.dr*100)-Math.round(+a.cr*100):Math.round(+a.closing*100);
          const line=pnl?(a.type==='Income'?'Income':['51001','EXP-500'].includes(a.code)?'Cost of goods sold':'Other expenses'):
            a.type==='Asset'?'Assets':a.type==='Liability'?'Liabilities':a.type==='Equity'?'Posted equity':'Unclosed earnings to date';
          const positive=pnl?a.type==='Expense':a.type==='Asset';
          (accountsByLine[line]??=[]).push({id:a.id,code:a.code,name:a.name,amount:money(positive?cents:-cents)});
        }
        return {accountsByLine,columns:['Statement line','PKR'],rows:lines.map(([label,v])=>[label,money(v)]),total:lines.length,notes};
      }
      case 'financial/trial-balance': {
        if(['simple','network-main'].includes(process.env.MYSHOP_MODE||'')){
          // Totals cover the complete tenant period, including accounts with only an opening balance.
          const balances=await db.query(`WITH b AS (
            SELECT a.id,a.code,a.name,a.type,
              coalesce(sum(le.debit-le.credit) FILTER(WHERE je.date<$2),0) opening,
              coalesce(sum(le.debit) FILTER(WHERE je.date>=$2),0) dr,
              coalesce(sum(le.credit) FILTER(WHERE je.date>=$2),0) cr,
              sum(le.debit-le.credit) closing
            FROM ledger_entries le JOIN journal_entries je ON je.id=le.journal_entry_id AND le.tenant_id=je.tenant_id
            JOIN accounts a ON a.id=le.account_id AND a.tenant_id=le.tenant_id
            WHERE le.tenant_id=$1 AND je.status='Posted' AND je.date<$3 GROUP BY a.id,a.code,a.name,a.type)
            SELECT * FROM b WHERE opening<>0 OR dr<>0 OR cr<>0 ORDER BY code,name`,[p.tenantId,start,endExclusive]);
          const all=balances.map((a:any)=>[a.code??'',a.name,a.type,Number(a.dr),Number(a.cr),
            Math.max(0,+a.opening),Math.max(0,-a.opening),Math.max(0,+a.closing),Math.max(0,-a.closing)]);
          const totals=[3,4,5,6,7,8].map(i=>all.reduce((n:number,row:any[])=>n+Math.round(row[i]*100),0)/100);
          all.push(['','Grand total','',...totals]);
          return {columns:['Code','Account','Type','Movement Dr','Movement Cr','Opening Dr','Opening Cr','Closing Dr','Closing Cr'],
            rowRefs:[...balances.map((a:any)=>a.id),null].slice(off,off+lim),rows:all.slice(off,off+lim),total:all.length,notes:[`Shop totals · Movements Dr ${totals[0]} / Cr ${totals[1]} · Closing Dr ${totals[4]} / Cr ${totals[5]}`]};
        }
        const data = await db.query(
          `SELECT a.code, a.name, a.type,
                  COALESCE(SUM(le.debit), 0) AS debit,
                  COALESCE(SUM(le.credit), 0) AS credit
           FROM ledger_entries le
           JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
           JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
           WHERE le.tenant_id = $1
             AND je.date >= $2 AND je.date < $3
           GROUP BY a.id, a.code, a.name, a.type
           HAVING COALESCE(SUM(le.debit), 0) <> 0 OR COALESCE(SUM(le.credit), 0) <> 0
           ORDER BY CASE WHEN a.code IS NULL OR trim(COALESCE(a.code, '')) = '' THEN 1 ELSE 0 END, a.name
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Code', 'Account', 'Type', 'Debit', 'Credit'],
          rows: data.map((r: any) => [r.code ?? '', r.name, r.type, Number(r.debit), Number(r.credit)]),
          total: data.length,
        };
      }
      case 'financial/income-summary': {
        const data = await db.query(
          `SELECT COUNT(*) FILTER (WHERE correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(grand_total), 0) AS gross,
                  COALESCE(SUM(discount_total), 0) AS discounts,
                  COALESCE(SUM(tax_total), 0) AS tax,
                  COALESCE(SUM(grand_total), 0) AS net_proxy
           FROM shop_sales
           WHERE tenant_id = $1 AND status = 'Completed'
             AND created_at >= $2 AND created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR branch_id = CAST($4 AS TEXT))`,
          [p.tenantId, start, endExclusive, br]
        );
        const r = data[0] as any;
        return {
          columns: ['Orders', 'Invoice value', 'Included discounts', 'Tax', 'Billed after discount'],
          rows: [[Number(r.orders), Number(r.gross), Number(r.discounts), Number(r.tax), Number(r.net_proxy)]],
          total: 1,
        };
      }
      case 'financial/tax-report': {
        // WP-08-Q6: sales tax charged on POS sales and Cloud mobile orders, and given back on returns, split by how it is
        // in the books. A document whose own journal has a Sales Tax Payable (21104) line was posted under the release-2
        // rule; one without (tax charged before the upgrade) had its tax booked inside Retail Sales and is not in Sales
        // Tax Payable — historical postings are never changed, so it is shown apart. The posted part must equal the
        // Sales Tax Payable movement for the period; any difference (e.g. a manual journal on 21104) is shown.
        const brClause = `(COALESCE(CAST($4 AS TEXT), '') = '' OR branch_id = CAST($4 AS TEXT))`;
        const posted = (idCol: string) =>
          `EXISTS (SELECT 1 FROM journal_entries je JOIN ledger_entries le ON le.journal_entry_id = je.id AND le.tenant_id = je.tenant_id
                   JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
                   WHERE je.tenant_id = $1 AND je.source_id = CAST(${idCol} AS TEXT) AND a.code = '21104')`;
        const split = async (sql: string, params: unknown[]) => {
          const r = ((await db.query(sql, params))[0] as any) ?? {}; // an error is an error, never a silent 0
          const all = Number(r.a ?? 0);
          const inBooks = Number(r.p ?? 0);
          return { all, posted: inBooks, before: Math.round((all - inBooks) * 100) / 100 };
        };
        const pos = await split(
          `SELECT COALESCE(SUM(s.tax_total), 0) AS a, COALESCE(SUM(s.tax_total) FILTER (WHERE ${posted('s.id')}), 0) AS p
           FROM shop_sales s WHERE s.tenant_id = $1 AND s.status = 'Completed' AND s.created_at >= $2 AND s.created_at < $3 AND ${brClause.replace(/branch_id/g, 's.branch_id')}`,
          [p.tenantId, start, endExclusive, br]
        );
        const mobile = await split(
          `SELECT COALESCE(SUM(o.tax_total), 0) AS a, COALESCE(SUM(o.tax_total) FILTER (WHERE ${posted('o.id')}), 0) AS p
           FROM mobile_orders o WHERE o.tenant_id = $1 AND o.status = 'Delivered' AND o.updated_at >= $2 AND o.updated_at < $3 AND ${brClause.replace(/branch_id/g, 'o.branch_id')}`,
          [p.tenantId, start, endExclusive, br]
        );
        // Returns: posted ones carry their tax (tax_total). A return made before the upgrade recorded no tax (the refund
        // held it); its tax is derived from the returned sale lines (line tax × returned ÷ sold) and labelled so.
        const retRows = ((await db.query(
          `SELECT COALESCE(SUM(r.tax_total) FILTER (WHERE ${posted('r.id')}), 0) AS p,
                  COALESCE((SELECT SUM(si.tax_amount * ri.quantity / NULLIF(si.quantity, 0))
                            FROM shop_sales_returns r2 JOIN shop_sales_return_items ri ON ri.sales_return_id = r2.id AND ri.tenant_id = r2.tenant_id
                            JOIN shop_sale_items si ON si.id = ri.sale_line_item_id AND si.tenant_id = ri.tenant_id
                            WHERE r2.tenant_id = $1 AND r2.created_at >= $2 AND r2.created_at < $3
                              AND ${brClause.replace(/branch_id/g, 'r2.branch_id')} AND NOT ${posted('r2.id')}), 0) AS d
           FROM shop_sales_returns r WHERE r.tenant_id = $1 AND r.created_at >= $2 AND r.created_at < $3 AND ${brClause.replace(/branch_id/g, 'r.branch_id')}`,
          [p.tenantId, start, endExclusive, br]
        ))[0] as any) ?? {};
        const retPosted = Math.round(Number(retRows.p ?? 0) * 100) / 100;
        const retBefore = Math.round(Number(retRows.d ?? 0) * 100) / 100;
        const returned = { all: Math.round((retPosted + retBefore) * 100) / 100, posted: retPosted, before: retBefore };
        const one = async (sql: string, params: unknown[]) => Number(((await db.query(sql, params))[0] as any)?.v ?? 0);
        const books = await one(
          `SELECT COALESCE(SUM(le.credit), 0) - COALESCE(SUM(le.debit), 0) AS v FROM ledger_entries le
           JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
           JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
           WHERE le.tenant_id = $1 AND a.code = '21104' AND je.date >= $2 AND je.date < $3`,
          [p.tenantId, start, endExclusive]
        );
        const input = await one(
          `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM expenses WHERE tenant_id = $1 AND expense_date >= $2 AND expense_date <= $3 AND ${brClause}`,
          [p.tenantId,p.dateFrom,p.dateTo,br]
        );
        const r2 = (v: number) => Math.round(v * 100) / 100;
        const net = (k: 'all' | 'posted' | 'before') => r2(pos[k] + mobile[k] - returned[k]);
        const output = net('all');
        return {
          columns: ['Line', 'POS sales', 'Mobile orders', 'Given back (returns)', 'Net output tax'],
          rows: [
            ['Sales tax charged to customers', pos.all, mobile.all, returned.all, output],
            ['— posted to Sales Tax Payable (release-2 rule)', pos.posted, mobile.posted, returned.posted, net('posted')],
            ['— charged before the upgrade, booked inside revenue (not in Sales Tax Payable; its returns derived from the returned sale lines)', pos.before, mobile.before, returned.before, net('before')],
            ['Sales Tax Payable movement in the books', null, null, null, r2(books)],
            ['Difference: posted − books (0 when they agree)', null, null, null, r2(net('posted') - books)],
            ['Input tax (expenses)', null, null, null, r2(input)],
            ['Net tax position (output − input)', null, null, null, r2(output - input)],
          ],
          total: 7,
        };
      }
      case 'financial/accounts-receivable-aging': {
        const data = await db.query(
          `SELECT COALESCE(c.name, 'Customer') AS customer,
                  SUM(CASE WHEN kl.type = 'debit' THEN kl.amount ELSE -kl.amount END) AS balance,
                  to_char(${instantSql("MIN(CASE WHEN kl.type = 'debit' THEN kl.created_at END)")} AT TIME ZONE $5, 'YYYY-MM-DD') AS oldest_debit
           FROM khata_ledger kl
           JOIN contacts c ON c.id = kl.customer_id AND c.tenant_id = kl.tenant_id
           WHERE kl.tenant_id = $1 AND kl.created_at<$4
           GROUP BY c.id, c.name
           HAVING SUM(CASE WHEN kl.type = 'debit' THEN kl.amount ELSE -kl.amount END) > 0.01
           ORDER BY 2 DESC,c.id
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off, endExclusive, tz]
        );
        // UAT25 D-11: the oldest debit is the shop's business date (shop time zone), never a raw timestamp string.
        return {
          columns: ['Customer', 'Open balance', 'Oldest debit'],
          rows: data.map((r: any) => [r.customer, Number(r.balance), String(r.oldest_debit ?? '')]),
          total: data.length,
        };
      }
      case 'suppliers/outstanding-payables':
      case 'financial/accounts-payable-aging': {
        // Reverse only allocations effective after the cutoff. Initial payments are already in balance_due.
        const data=await db.query(
          `WITH bills AS (
             SELECT pb.id,pb.bill_number,pb.due_date,pb.bill_date,v.name AS vendor,
               pb.balance_due+COALESCE((
                 SELECT SUM(x.amount) FROM purchase_bill_payments x
                 JOIN supplier_payments s ON s.tenant_id=x.tenant_id AND s.id=x.supplier_payment_id
                 WHERE x.tenant_id=pb.tenant_id AND x.purchase_bill_id=pb.id AND s.payment_date >= $2
               ),0) AS balance_due
             FROM purchase_bills pb
             JOIN shop_vendors v ON v.id=pb.supplier_id AND v.tenant_id=pb.tenant_id
             WHERE pb.tenant_id=$1 AND pb.is_posted AND pb.status NOT IN ('Cancelled','Draft')
               AND pb.bill_date < $2
           ) SELECT vendor,bill_number,balance_due,
                  to_char(${instantSql('bill_date')} AT TIME ZONE $3,'YYYY-MM-DD') AS bill_date,
                  to_char(${instantSql('due_date')} AT TIME ZONE $3,'YYYY-MM-DD') AS due_date
             FROM bills WHERE balance_due>0
             ORDER BY bills.due_date NULLS LAST,bills.bill_date,bills.id LIMIT $4 OFFSET $5`,
          [p.tenantId,endExclusive,tz,lim,off]);
        return {columns:['Supplier','Bill #','Balance due','Due date','Bill date','Days overdue'],
          rows:data.map(r=>[r.vendor,r.bill_number,Number(r.balance_due),r.due_date||'Due date not set',r.bill_date,
            r.due_date?Math.max(0,(Date.parse(p.dateTo)-Date.parse(r.due_date))/86400000):null]),
          total:data.length,notes:['Posted supplier bills at '+p.dateTo+' · PKR. Only explicit due dates determine overdue days.']};
      }
      case 'financial/cost-of-goods-sold': {
        // UAT25 D-03: the report follows the ledger. Sale-line cost of Completed and Refunded sales in the period, less the
        // cost a return put back on the shelf in the period (restocked lines only, at the cost the return reversed: the
        // sale-line snapshot, else the original sale movement; a reversed return's mirror lines add it back), plus the
        // correction adjustments (CB-1: all branches add every adjustment; a branch adds only its attributed share).
        // Damaged (not restocked) returns stay in COGS, as in the ledger. Report only: no journal is touched.
        const adj = await correctionCogsByProduct(db, p.tenantId, start, endExclusive, br);
        const lines = await db.query(
          `SELECT p.id, p.sku,
                  COALESCE(SUM(si.quantity * COALESCE(si.unit_cost_at_sale, p.average_cost, p.cost_price, 0)), 0) AS cogs
           FROM shop_sale_items si
           JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
           JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
           WHERE si.tenant_id = $1 AND s.status IN ('Completed', 'Refunded')
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY p.id, p.sku`,
          [p.tenantId, start, endExclusive, br]
        );
        const returned = await db.query(
          `SELECT p.id, p.sku,
                  COALESCE(SUM(ri.quantity * COALESCE(si.unit_cost_at_sale,
                    (SELECT m.unit_cost FROM shop_inventory_movements m
                      WHERE m.tenant_id = si.tenant_id AND m.reference_id = s.id AND m.product_id = si.product_id AND m.type = 'Sale'
                      ORDER BY m.created_at ASC NULLS LAST LIMIT 1), 0)), 0) AS cost
           FROM shop_sales_return_items ri
           JOIN shop_sales_returns r ON r.id = ri.sales_return_id AND r.tenant_id = ri.tenant_id
           JOIN shop_sale_items si ON si.id = ri.sale_line_item_id AND si.tenant_id = ri.tenant_id
           JOIN shop_sales s ON s.id = r.original_sale_id AND s.tenant_id = r.tenant_id
           JOIN shop_products p ON p.id = ri.product_id AND p.tenant_id = ri.tenant_id
           WHERE ri.tenant_id = $1 AND ri.restock AND r.original_sale_id IS NOT NULL
             AND r.return_date >= $2 AND r.return_date < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY p.id, p.sku`,
          [p.tenantId, start, endExclusive, br]
        );
        const bySku = new Map<string, { sku: string; sale: number; ret: number; adj: number }>();
        for (const r of lines as any[]) bySku.set(String(r.id), { sku: r.sku, sale: Number(r.cogs), ret: 0, adj: 0 });
        for (const r of returned as any[]) {
          const row = bySku.get(String(r.id)) ?? { sku: r.sku, sale: 0, ret: 0, adj: 0 };
          row.ret = Number(r.cost);
          bySku.set(String(r.id), row);
        }
        for (const [id, a] of adj) {
          const row = bySku.get(id) ?? { sku: a.sku, sale: 0, ret: 0, adj: 0 };
          row.adj = a.branch;
          bySku.set(id, row);
        }
        const all = [...bySku.entries()]
          .map(([id, r]) => ({ id, sku: r.sku, cogs: Math.round((r.sale - r.ret + r.adj) * 100) / 100 }))
          .filter((r) => Math.abs(r.cogs) >= 0.005)
          .sort((a, b) => b.cogs - a.cogs || a.id.localeCompare(b.id));
        const page = all.slice(off, off + lim);
        return {
          columns: ['SKU', 'COGS (est.)'],
          rows: page.map((r) => [r.sku, r.cogs]),
          total: page.length,
          ...(returned.length > 0 || adj.size > 0 ? { notes: [
            ...(returned.length > 0 ? ['Cost of sales less the cost of returned items put back in stock; damaged returns stay in cost of sales.'] : []),
            ...(adj.size > 0 ? cogsNotes(adj, !!br) : []),
          ] } : {}),
        };
      }
      case 'financial/ledger-reports': {
        const data = await db.query(
          `SELECT je.id, to_char(${instantSql('je.date')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') AS posted,
                  je.reference,a.code,to_char(${instantSql('je.created_at')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') AS recorded,
                  a.name AS account,
                  le.debit,
                  le.credit
           FROM ledger_entries le
           JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
           JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
           WHERE le.tenant_id = $1 AND je.status='Posted'
             AND je.date >= $2 AND je.date < $3
           ORDER BY je.date,je.created_at,je.id,le.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off,tz]
        );
        return {
          rowRefs:data.map((r:any)=>r.id),
          columns: ['Effective', 'Reference', 'Account', 'Debit', 'Credit','Code','Recorded'],
          rows: data.map((r: any) => [
            String(r.posted),
            r.reference,
            r.account,
            Number(r.debit),
            Number(r.credit),r.code,r.recorded,
          ]),
          total: data.length,
        };
      }
      case 'financial/journal-reports': {
        const data = await db.query(
          `SELECT to_char(${instantSql('je.date')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD HH24:MI:SS') AS posted,
                  je.reference,
                  je.description,
                  je.status,
                  (SELECT COUNT(*) FROM ledger_entries le WHERE le.journal_entry_id = je.id AND le.tenant_id=je.tenant_id) AS lines
           FROM journal_entries je
           WHERE je.tenant_id = $1 AND je.status='Posted'
             AND je.date >= $2 AND je.date < $3
           ORDER BY je.date DESC,je.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Posted', 'Reference', 'Description', 'Status', 'Lines'],
          rows: data.map((r: any) => [
            String(r.posted),
            r.reference,
            r.description ?? '',
            r.status,
            Number(r.lines),
          ]),
          total: data.length,
        };
      }
      case 'customers/customer-ledger': {
        const data = await db.query(
          `SELECT CAST(kl.created_at AS TEXT) AS at,
                  COALESCE(c.name, 'Customer') AS customer,
                  kl.type,
                  kl.amount,
                  COALESCE(kl.note, '') AS note
           FROM khata_ledger kl
           JOIN contacts c ON c.id = kl.customer_id AND c.tenant_id = kl.tenant_id
           WHERE kl.tenant_id = $1
             AND kl.created_at >= $2 AND kl.created_at < $3
           ORDER BY kl.created_at DESC,kl.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['At', 'Customer', 'Type', 'Amount', 'Note'],
          rows: data.map((r: any) => [String(r.at), r.customer, r.type, Number(r.amount), r.note]),
          total: data.length,
        };
      }
      case 'customers/customer-purchase-history': {
        const data = await db.query(
          `SELECT s.sale_number,
                  to_char(${instantSql('s.created_at')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD HH24:MI:SS') AS at,
                  ${nameFor('c')} AS customer,
                  s.grand_total,
                  s.payment_method
           FROM shop_sales s
           LEFT JOIN contacts c ON c.id = s.customer_id AND c.tenant_id = s.tenant_id
           ${buyerJoin}
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           ORDER BY s.created_at DESC,s.id DESC
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Sale #', 'At', 'Customer', 'Total', 'Payment'],
          rows: data.map((r: any) => [r.sale_number, String(r.at), r.customer, Number(r.grand_total), r.payment_method]),
          total: data.length,
        };
      }
      case 'customers/top-customers': {
        const data = await db.query(
          `SELECT ${nameFor('c')} AS customer,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue, CASE WHEN s.payment_method='Hybrid COD' THEN 'Hybrid' ELSE 'Counter' END AS channel
           FROM shop_sales s
           LEFT JOIN contacts c ON c.id = s.customer_id AND c.tenant_id = s.tenant_id
           ${buyerJoin}
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY c.id,c.name,(s.payment_method='Hybrid COD')${linkBuyer?',h.buyer,h.label':''}
           ORDER BY revenue DESC,1,c.id,channel${linkBuyer?',h.buyer':''}
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Customer', 'Orders', 'Revenue',...(hybridReport?['Channel']:[])],
          rows: data.map((r: any) => [r.customer, Number(r.orders), Number(r.revenue),...(hybridReport?[r.channel]:[])]),
          total: data.length,
        };
      }
      case 'customers/customer-retention':
      case 'customers/customer-lifetime-value':
      case 'customers/repeat-purchase-analysis': {
        const buyer=linkBuyer?"COALESCE('customer:'||c.id,'online:'||h.buyer)":"'customer:'||c.id";
        const data=await db.query(`WITH purchases AS (
           SELECT s.id,s.created_at,s.grand_total,${buyer} AS buyer,${nameFor('c')} AS label
           FROM shop_sales s LEFT JOIN contacts c ON c.id=s.customer_id AND c.tenant_id=s.tenant_id
           ${buyerJoin}
           WHERE s.tenant_id=$1 AND s.status='Completed' AND s.created_at >= $2 AND s.created_at<$3
             AND ($4::text IS NULL OR s.branch_id=$4) AND ${buyer} IS NOT NULL
             AND s.correction_status IS DISTINCT FROM 'reversal'
        ), gaps AS (
           SELECT *,created_at-lag(created_at) OVER(PARTITION BY buyer ORDER BY created_at,id) AS gap FROM purchases
        ) SELECT buyer,MIN(label) label,COUNT(*) n,SUM(grand_total) spend,COUNT(gap) intervals,
            ROUND(AVG(extract(epoch FROM gap))/3600,2) hours FROM gaps GROUP BY buyer
          ${slug==='repeat-purchase-analysis'?'HAVING COUNT(*)>1':''} ORDER BY spend DESC,buyer
          ${slug==='customer-lifetime-value'?'LIMIT $5 OFFSET $6':''}`,
          [p.tenantId,start,endExclusive,br,...(slug==='customer-lifetime-value'?[lim,off]:[])]);
        const notes=['Identified buyers with completed invoices in this period. Same-day purchases count separately. Excludes anonymous tickets. No projection.'];
        const repeat=slug==='repeat-purchase-analysis';
        return {columns:['Buyer','Invoices','Period spend',...(repeat?['Intervals','Average hours']:['Purchase frequency'])],
          rows:data.map(r=>[r.label,+r.n,+r.spend,...(repeat?[+r.intervals,Number(r.hours)]:[r.n>1?'Repeat':'Single'])]),total:data.length,notes};
      }
      case 'customers/customer-aging': {
        const data = await db.query(
          `SELECT COALESCE(c.name, 'Customer') AS customer,
                  SUM(CASE WHEN kl.type = 'debit' THEN kl.amount ELSE -kl.amount END) AS open_balance,
                  MAX(kl.created_at) AS last_activity
           FROM khata_ledger kl
           JOIN contacts c ON c.id = kl.customer_id AND c.tenant_id = kl.tenant_id
           WHERE kl.tenant_id = $1 AND kl.created_at<$4
           GROUP BY c.id, c.name
           HAVING SUM(CASE WHEN kl.type = 'debit' THEN kl.amount ELSE -kl.amount END) > 0.01
           ORDER BY 2 DESC,c.id
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off,endExclusive]
        );
        return {
          columns: ['Customer', 'Open balance', 'Last activity'],
          rows: data.map((r: any) => [r.customer, Number(r.open_balance), String(r.last_activity)]),
          total: data.length,
        };
      }
      case 'customers/loyalty-reports': {
        const data = await db.query(
          `SELECT COALESCE(SUM(s.points_earned), 0) AS earned,
                  COALESCE(SUM(s.points_redeemed), 0) AS redeemed,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders
           FROM shop_sales s
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))`,
          [p.tenantId, start, endExclusive, br]
        );
        const r = data[0] as any;
        const mem = await db
          .query(
            `SELECT COUNT(*) AS n, COALESCE(SUM(points_balance), 0) AS pts
             FROM shop_loyalty_members WHERE tenant_id = $1`,
            [p.tenantId]
          )
          ;
        const m = mem[0] as any;
        return {
          columns: ['Points earned (sales)', 'Points redeemed', 'Completed orders', 'Members', 'Points on hand'],
          rows: [[Number(r.earned), Number(r.redeemed), Number(r.orders), Number(m.n), Number(m.pts)]],
          total: 1,
        };
      }
      case 'suppliers/supplier-ledger': {
        const data=await db.query(`WITH events AS (
           SELECT id,supplier_id,bill_date at_time,bill_number ref,total_amount credit,0::numeric debit
             FROM purchase_bills WHERE tenant_id=$1 AND is_posted AND status NOT IN ('Cancelled','Draft') AND bill_date<$3
           UNION ALL
           SELECT id,supplier_id,payment_date,COALESCE(reference,'Payment'),0,amount FROM supplier_payments
             WHERE tenant_id=$1 AND payment_date<$3
         ), lines AS (
           SELECT supplier_id,$2::timestamp at_time,'Opening' ref,null::text id,
                  SUM(credit-debit) credit,0::numeric debit FROM events WHERE at_time<$2 GROUP BY supplier_id
           UNION ALL SELECT supplier_id,at_time,ref,id,credit,debit FROM events WHERE at_time>=$2
         ) SELECT v.name, l.ref, l.debit,l.credit,l.id,
            to_char(${instantSql('l.at_time')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') moment,
            SUM(credit-debit) OVER (PARTITION BY supplier_id ORDER BY at_time,l.id NULLS FIRST) running
           FROM lines l JOIN shop_vendors v ON v.id=l.supplier_id AND v.tenant_id=$1
           ORDER BY v.name,v.id,at_time,l.id NULLS FIRST LIMIT $4 OFFSET $5`,[p.tenantId,start,endExclusive,lim,off,tz]);
        return {columns:['Supplier','Effective','Document','Debit','Credit','Payable balance'],
          rows:data.map(r=>[r.name,r.id?r.moment:null,r.ref,r.id?+r.debit:null,r.id?+r.credit:null,+r.running]),
          total:data.length,notes:['Positive balance is owed by the shop. Bills increase payables. Supplier payments include unallocated credit.']};
      }
      case 'suppliers/supplier-purchases': {
        const data = await db.query(
          `SELECT pb.bill_number,
                  v.name AS vendor,
                  to_char(${instantSql('pb.bill_date')} AT TIME ZONE '${tz.replace(/'/g,"''")}','YYYY-MM-DD') AS bill_date,
                  pb.total_amount,
                  pb.status
           FROM purchase_bills pb
           JOIN shop_vendors v ON v.id = pb.supplier_id AND v.tenant_id = pb.tenant_id
           WHERE pb.tenant_id = $1 AND pb.is_posted AND pb.status NOT IN ('Cancelled','Draft')
             AND pb.bill_date >= $2 AND pb.bill_date < $3
           ORDER BY pb.bill_date DESC,pb.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Bill #', 'Vendor', 'Date', 'Total', 'Status'],
          rows: data.map((r: any) => [r.bill_number, r.vendor, String(r.bill_date), Number(r.total_amount), r.status]),
          total: data.length,
        };
      }
      case 'suppliers/purchase-trends': {
        const isPg = db.getType() === 'postgres';
        const wk = isPg
          ? `TO_CHAR(date_trunc('week', (${instantSql('pb.bill_date')} AT TIME ZONE '${tz.replace(/'/g,"''")}')), 'YYYY-MM-DD')`
          : `strftime('%Y-W%W', pb.bill_date)`;
        const data = await db.query(
          `SELECT ${wk} AS week,
                  COALESCE(SUM(pb.total_amount), 0) AS spend,
                  COUNT(*) AS bills
           FROM purchase_bills pb
           WHERE pb.tenant_id = $1 AND pb.is_posted AND pb.status NOT IN ('Cancelled','Draft')
             AND pb.bill_date >= $2 AND pb.bill_date < $3
           GROUP BY 1
           ORDER BY 1`,
          [p.tenantId, start, endExclusive]
        );
        return {
          columns: ['Week', 'Spend', 'Bills'],
          rows: data.map((r: any) => [String(r.week), Number(r.spend), Number(r.bills)]),
          total: data.length,
        };
      }
      case 'suppliers/price-variance': {
        const data = await db.query(
          `SELECT p.sku,
                  AVG(pbi.unit_cost) AS avg_bill_cost,
                  COALESCE(MAX(p.average_cost), MAX(p.cost_price), 0) AS product_cost,
                  AVG(pbi.unit_cost) - COALESCE(MAX(p.average_cost), MAX(p.cost_price), 0) AS variance
           FROM purchase_bill_items pbi
           JOIN purchase_bills pb ON pb.id = pbi.purchase_bill_id AND pb.tenant_id = pbi.tenant_id
           JOIN shop_products p ON p.id = pbi.product_id AND p.tenant_id = pbi.tenant_id
           WHERE pbi.tenant_id = $1 AND pb.is_posted AND pb.status NOT IN ('Cancelled','Draft')
             AND pb.bill_date >= $2 AND pb.bill_date < $3
           GROUP BY p.id, p.sku
           ORDER BY ABS(AVG(pbi.unit_cost) - COALESCE(MAX(p.average_cost), MAX(p.cost_price), 0)) DESC,p.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['SKU', 'Avg bill cost', 'Product cost', 'Variance'],
          rows: data.map((r: any) => [r.sku, Number(r.avg_bill_cost), Number(r.product_cost), Number(r.variance)]),
          total: data.length,
        };
      }
      case 'suppliers/vendor-performance': {
        const data = await db.query(
          `SELECT v.name AS vendor,
                  COUNT(DISTINCT pb.id) AS bills,
                  COALESCE(SUM(pb.total_amount), 0) AS spend
           FROM purchase_bills pb
           JOIN shop_vendors v ON v.id = pb.supplier_id AND v.tenant_id = pb.tenant_id
           WHERE pb.tenant_id = $1 AND pb.is_posted AND pb.status NOT IN ('Cancelled','Draft')
             AND pb.bill_date >= $2 AND pb.bill_date < $3
           GROUP BY v.id, v.name
           ORDER BY spend DESC,v.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Vendor', 'Bills', 'Spend'],
          rows: data.map((r: any) => [r.vendor, Number(r.bills), Number(r.spend)]),
          total: data.length,
        };
      }
      case 'inventory/dead-stock': {
        const data = await db.query(
          `SELECT p.sku,
                  p.name,
                  COALESCE(SUM(i.quantity_on_hand), 0) AS on_hand
           FROM shop_products p
           JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = p.tenant_id
           WHERE p.tenant_id = $1
             AND NOT EXISTS (
               SELECT 1 FROM shop_sale_items si
               JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
               WHERE si.product_id = p.id AND s.status = 'Completed'
                 AND s.created_at >= $2 AND s.created_at < $3
                 AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
             )
           GROUP BY p.id, p.sku, p.name
           HAVING COALESCE(SUM(i.quantity_on_hand), 0) > 0
           ORDER BY on_hand DESC
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'On hand'],
          rows: data.map((r: any) => [r.sku, r.name, Number(r.on_hand)]),
          total: data.length,
        };
      }
      case 'inventory/expiry-report': {
        const isPgEx = db.getType() === 'postgres';
        const expirySql = isPgEx
          ? `SELECT p.sku,
                    ib.batch_no,
                    CAST(ib.expiry_date AS TEXT) AS expiry_date,
                    ib.quantity_remaining,
                    w.name AS warehouse
             FROM inventory_batches ib
             JOIN shop_products p ON p.id = ib.product_id AND p.tenant_id = ib.tenant_id
             JOIN shop_warehouses w ON w.id = ib.warehouse_id AND w.tenant_id = ib.tenant_id
             WHERE ib.tenant_id = $1
               AND ib.quantity_remaining > 0
               AND ib.expiry_date IS NOT NULL
               AND ib.expiry_date BETWEEN $5::date AND $4::date
             ORDER BY ib.expiry_date ASC,ib.id
             LIMIT $2 OFFSET $3`
          : `SELECT p.sku,
                    ib.batch_no,
                    CAST(ib.expiry_date AS TEXT) AS expiry_date,
                    ib.quantity_remaining,
                    w.name AS warehouse
             FROM inventory_batches ib
             JOIN shop_products p ON p.id = ib.product_id AND p.tenant_id = ib.tenant_id
             JOIN shop_warehouses w ON w.id = ib.warehouse_id AND w.tenant_id = ib.tenant_id
             WHERE ib.tenant_id = $1
               AND ib.quantity_remaining > 0
               AND ib.expiry_date IS NOT NULL
               AND date(ib.expiry_date) BETWEEN date($5) AND date($4)
             ORDER BY ib.expiry_date ASC,ib.id
             LIMIT $2 OFFSET $3`;
        const data = await db.query(expirySql, [p.tenantId, lim, off, p.dateTo,p.dateFrom]);
        return {
          columns: ['SKU', 'Batch', 'Expiry', 'Qty left', 'Warehouse'],
          rows: data.map((r: any) => [r.sku, r.batch_no, String(r.expiry_date), Number(r.quantity_remaining), r.warehouse]),
          total: data.length,
        };
      }
      case 'inventory/batch-tracking': {
        const data = await db.query(
          `SELECT p.sku,
                  ib.batch_no,
                  CAST(ib.expiry_date AS TEXT) AS expiry_date,
                  CASE WHEN ib.updated_at<$4 THEN ib.quantity_remaining END quantity_remaining,
                  w.name AS warehouse
           FROM inventory_batches ib
           JOIN shop_products p ON p.id = ib.product_id AND p.tenant_id = ib.tenant_id
           JOIN shop_warehouses w ON w.id = ib.warehouse_id AND w.tenant_id = ib.tenant_id
           WHERE ib.tenant_id = $1 AND ib.created_at<$4
           ORDER BY w.name,p.sku,ib.id
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off,endExclusive]
        );
        return {
          columns: ['SKU', 'Batch', 'Expiry', 'Qty left', 'Warehouse'],
          rows: data.map((r: any) => [r.sku, r.batch_no, String(r.expiry_date ?? ''), r.quantity_remaining==null?null:Number(r.quantity_remaining), r.warehouse]),
          notes:['Lots received through cutoff. A dash indicates later changes without an archived balance.'],
          total: data.length,
        };
      }
      case 'inventory/warehouse-stock': {
        const data = await db.query(
          `SELECT w.name AS warehouse,
                  COUNT(DISTINCT i.product_id) AS skus,
                  COALESCE(SUM(i.quantity_on_hand), 0) AS units,
                  COALESCE(SUM(i.quantity_on_hand * p.cost_price), 0) AS value_proxy
           FROM shop_inventory i
           JOIN shop_warehouses w ON w.id = i.warehouse_id AND w.tenant_id = i.tenant_id
           JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
           WHERE i.tenant_id = $1
           GROUP BY w.id, w.name
           ORDER BY value_proxy DESC`,
          [p.tenantId]
        );
        return {
          columns: ['Warehouse', 'SKUs', 'Units', 'Value (qty × cost_price)'],
          rows: data.map((r: any) => [r.warehouse, Number(r.skus), Number(r.units), Number(r.value_proxy)]),
          total: data.length,
        };
      }
      case 'inventory/inventory-movement': {
        const data = await db.query(
          `SELECT m.type,
                  COUNT(*) AS movements,SUM(m.quantity) AS net,COUNT(DISTINCT m.reference_id) refs,
                  COALESCE(SUM(ABS(m.quantity)), 0) AS qty_abs
           FROM shop_inventory_movements m
           WHERE m.tenant_id = $1
             AND m.created_at >= $2 AND m.created_at < $3
           GROUP BY m.type
           ORDER BY qty_abs DESC,m.type`,
          [p.tenantId, start, endExclusive]
        );
        return {
          columns: ['Type', 'Movement lines', 'Units moved','Net change','References'],
          rows: data.map((r: any) => [r.type, Number(r.movements), Number(r.qty_abs),Number(r.net),Number(r.refs)]),
          total: data.length,
        };
      }
      case 'inventory/reorder-suggestions': {
        const data = await db.query(
          `SELECT p.sku,
                  p.name,
                  w.name AS warehouse,
                  i.quantity_on_hand AS on_hand,
                  p.reorder_point,
                  (p.reorder_point - i.quantity_on_hand) AS deficit
           FROM shop_inventory i
           JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
           JOIN shop_warehouses w ON w.id = i.warehouse_id AND w.tenant_id = i.tenant_id
           WHERE i.tenant_id = $1 AND i.quantity_on_hand < p.reorder_point
           ORDER BY deficit DESC
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['SKU', 'Product', 'Warehouse', 'On hand', 'Reorder', 'Deficit'],
          rows: data.map((r: any) => [r.sku, r.name, r.warehouse, Number(r.on_hand), Number(r.reorder_point), Number(r.deficit)]),
          total: data.length,
        };
      }
      case 'inventory/stock-transfer-report':
      case 'multi_branch/inter-branch-transfers': {
        const data = await db.query(
          `SELECT CAST(m.created_at AS TEXT) AS at,
                  m.type,
                  p.sku,
                  m.quantity,
                  COALESCE(m.reason, '') AS reason
           FROM shop_inventory_movements m
           JOIN shop_products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id
           WHERE m.tenant_id = $1
             AND m.created_at >= $2 AND m.created_at < $3
             AND (
               LOWER(m.type) LIKE '%transfer%'
               OR LOWER(COALESCE(m.reason, '')) LIKE '%transfer%'
               OR LOWER(COALESCE(m.reason, '')) LIKE '%branch%'
             )
           ORDER BY m.created_at DESC,m.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['At', 'Type', 'SKU', 'Qty', 'Reason'],
          rows: data.map((r: any) => [String(r.at), r.type, r.sku, Number(r.quantity), r.reason]),
          total: data.length,
        };
      }
      case 'inventory/inventory-turnover': {
        const turnParams = [p.tenantId, start, endExclusive, br];
        let cogsVal = 0;
        let invVal = 0;
        const turnAdj = await correctionCogsByProduct(db, p.tenantId, start, endExclusive, br);
        const adjTotal = Math.round([...turnAdj.values()].reduce((t, a) => t + a.branch, 0) * 100) / 100;
        const turnNotes = turnAdj.size === 0 ? {} : { notes: cogsNotes(turnAdj, !!br) };
        if(db.getType()==='postgres'){
          const {stockPosition}=await import('./stockPosition.js');
          const position=await stockPosition('warehouse-stock',p,start,endExclusive);
          const inventory=position.rows.some(r=>r[3]==null)?null:position.rows.reduce((n,r)=>n+Number(r[3]),0);
          const [cost]=await db.query(`SELECT SUM(si.quantity*si.unit_cost_at_sale) c,
            COUNT(*) FILTER(WHERE si.unit_cost_at_sale IS NULL) missing FROM shop_sale_items si
            JOIN shop_sales s ON s.id=si.sale_id AND s.tenant_id=si.tenant_id
            WHERE si.tenant_id=$1 AND s.status='Completed' AND s.created_at>=$2 AND s.created_at<$3
            AND ($4::text IS NULL OR s.branch_id=$4)`,turnParams);
          const c=Number(cost.missing)?null:Number(cost.c??0)+adjTotal;
          return {columns:['Line cost sold','Closing inventory','Turnover proxy'],
            rows:[[c,inventory,c==null||inventory==null||inventory<=0?null:Math.round(c/inventory*10000)/10000]],
            total:1,notes:[...(turnNotes.notes??[]),(br?'Branch sale line costs / closing inventory at the mapped warehouse.':'Sale line costs / closing inventory across shop warehouses.')+' Undefined for missing cost or nonpositive stock value.']};
        }
        const cRow = await db.query(
          `SELECT COALESCE(SUM(si.quantity * COALESCE(si.unit_cost_at_sale, p.average_cost, p.cost_price, 0)), 0) AS c
           FROM shop_sale_items si
           JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
           JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
           WHERE si.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))`,
          turnParams
        );
        const vRow = await db.query(
          `SELECT COALESCE(SUM(sv.value), 0) AS v FROM (${stockValueRows('$1')}) sv`, // uat.30 N-4: at book cost
          [p.tenantId]
        );
        cogsVal = Number((cRow[0] as any)?.c ?? 0);
        if (adjTotal !== 0) cogsVal = Math.round((cogsVal + adjTotal) * 100) / 100;
        invVal = Number((vRow[0] as any)?.v ?? 0);
        const turns = invVal > 0 ? Math.round((cogsVal / invVal) * 10000) / 10000 : null;
        return {
          columns: ['COGS (est.)', 'Inventory value (est.)', 'Turns (COGS / value)'],
          rows: [[cogsVal, invVal, turns]],
          total: 1,
          ...turnNotes,
        };
      }
      case 'multi_branch/branch-ranking': {
        if (db.getType() === 'sqlite') {
          const d2 = await db.query(
            `SELECT COALESCE(b.name, 'Unassigned') AS branch,
                    COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                    COALESCE(SUM(s.grand_total), 0) AS revenue
             FROM shop_sales s
             LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
             WHERE s.tenant_id = $1 AND s.status = 'Completed'
               AND s.created_at >= $2 AND s.created_at < $3
             GROUP BY b.id, b.name
           ORDER BY revenue DESC,b.id
             LIMIT $3 OFFSET $4`,
            [p.tenantId, start, endExclusive, lim, off]
          );
          return {
            columns: ['Rank', 'Branch', 'Orders', 'Revenue'],
            rows: d2.map((r: any, i: number) => [off + i + 1, r.branch, Number(r.orders), Number(r.revenue)]),
            total: d2.length,
          };
        }
        const data = await db.query(
          `SELECT ROW_NUMBER() OVER (ORDER BY COALESCE(SUM(s.grand_total), 0) DESC) AS rank,
                  COALESCE(b.name, 'Unassigned') AS branch,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(s.grand_total), 0) AS revenue
           FROM shop_sales s
           LEFT JOIN shop_branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.status = 'Completed'
             AND s.created_at >= $2 AND s.created_at < $3
           GROUP BY b.id, b.name
           ORDER BY revenue DESC,b.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Rank', 'Branch', 'Orders', 'Revenue'],
          rows: data.map((r: any) => [Number(r.rank), r.branch, Number(r.orders), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'multi_branch/regional-sales-heatmap': {
        return {
          columns: ['Notice', 'Detail'],
          rows: [
            [
              'Geo not available',
              'POS sales do not store customer geo coordinates; use branch-level reports for density.',
            ],
          ],
          total: 1,
        };
      }
      case 'cash_shift/shift-closing-z-report':
      case 'cash_shift/interim-shift-report-x-report': {
        const closedOnly = key === 'cash_shift/shift-closing-z-report';
        const today=todayYmdInTimezone(tz);
        const live=!closedOnly && p.dateFrom<=today && today<=p.dateTo;
        const data = await db.query(
          `SELECT cs.id, cs.business_date::text business, to_char(${instantSql('cs.opening_time')} AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS') AS opened,
                  to_char(${instantSql('cs.closing_time')} AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS') AS closed,
                  cs.z_snapshot, cs.z_snapshot_version,
                  COALESCE(u.username, cs.cashier_id) AS cashier,
                  cs.opening_cash,
                  cs.closing_cash_expected,
                  cs.closing_cash_actual,
                  cs.variance_amount,
                  cs.status
           FROM cashier_shifts cs
           LEFT JOIN users u ON u.id = cs.cashier_id AND u.tenant_id = cs.tenant_id
           WHERE cs.tenant_id = $1
             AND ((cs.status='closed' AND cs.opening_time >= $2 AND cs.opening_time < $3)
                  OR ($8::boolean AND cs.status='open' AND cs.opening_time < $3))
             ${closedOnly ? "AND cs.status = 'closed'" : ''}
             AND ($6::text IS NULL OR EXISTS (SELECT FROM shop_terminals t WHERE t.id=cs.terminal_id AND t.tenant_id=cs.tenant_id AND t.branch_id=$6))
           ORDER BY cs.opening_time DESC,cs.id DESC
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off,br||null,tz,live]
        );
        // A report adapter must never compute live cash for a historical cutoff.
        const selected=data.filter(row=>row.status==='closed'||live);
        for (const row of selected) {
          if(row.status!=='open')continue;
          const stats=await getShiftService().getShiftStats(p.tenantId,row.id);
          if(['simple','network-main'].includes(process.env.MYSHOP_MODE||'')){
            const [header]=await db.query(`SELECT t.name terminal,b.name branch,coalesce(u.name,u.username) operator,
              to_char(transaction_timestamp() AT TIME ZONE $3,'YYYY-MM-DD HH24:MI:SS') cutoff,
              to_char(clock_timestamp() AT TIME ZONE $3,'YYYY-MM-DD HH24:MI:SS') generated
              FROM cashier_shifts c LEFT JOIN shop_terminals t ON t.tenant_id=c.tenant_id AND t.id=c.terminal_id
              LEFT JOIN shop_branches b ON b.tenant_id=t.tenant_id AND b.id=t.branch_id
              LEFT JOIN users u ON u.tenant_id=c.tenant_id AND u.id=c.cashier_id WHERE c.tenant_id=$1 AND c.id=$2`,[p.tenantId,row.id,tz]);
            const scope=stats.salesScope;
            // Only Simple days partition invoices. A Network drawer cannot own branch sales.
            const [review]=scope?.ids.length?await db.query(`SELECT count(*)::int n,
               sum(greatest(grand_total-total_paid,0)) shortage FROM shop_sales
               WHERE tenant_id=$1 AND id::text=ANY($2::text[]) AND payment_method='Hybrid COD'
                 AND ($3::text IS NULL OR branch_id=$3)`,[p.tenantId,scope.ids,br||null]):[];
            row.interim={...header,tz,counter:stats.cashCollected,rider:stats.riderCashReceived??0,khata:stats.khataCashReceived,
              refunds:stats.drawerRefunds,paidOut:stats.pettyCashUsed,
              ...(scope&&review?.n===scope.ids.length?{invoiced:scope.hybrid,shortage:Number(review.shortage)}:{})};
          }
          row.closing_cash_expected=stats.expectedCash;
          row.closing_cash_actual=null;
          row.variance_amount=null;
        }
        return {
          notes:['Closed shifts are final results by opening date, including later closing activity. Date selection '+p.dateFrom+' to '+p.dateTo+' ('+tz+').',
            ...(closedOnly?[]:[live?'Live X shows the entire open shift through today '+today+'.':'Open X is available only for ranges including today '+today+'. No historical live balance is inferred.'])],
          ...(!closedOnly?{interims:selected.map(r=>r.interim??null)}:{}),
          closingIds:selected.map(r=>r.status==='closed'&&validClosing(r.z_snapshot,r)?r.id:null),
          columns: ['Opened', 'Closed', 'Cashier', 'Opening cash', 'Expected close', 'Actual close', 'Variance', 'Status', 'Business date', 'Basis', 'Session'],
          rows: selected.map((r: any) => [
            String(r.opened),
            String(r.closed ?? ''),
            r.cashier,
            Number(r.opening_cash),
            r.closing_cash_expected === null || r.closing_cash_expected === undefined
              ? null
              : Number(r.closing_cash_expected),
            r.status==='open'?'Uncounted':r.closing_cash_actual==null?null:Number(r.closing_cash_actual),
            r.status==='open'?'Uncounted':r.variance_amount==null?null:Number(r.variance_amount),
            r.status,r.business||null,r.status==='open'?'Live X through '+today+' '+tz:validClosing(r.z_snapshot,r)?'Final by opening date':'Totals only · cash breakdown unavailable',String(r.id).slice(0,8).toUpperCase(),
          ]),
          total: selected.length,
        };
      }
      case 'cash_shift/cash-drawer-summary': {
        if (['simple','network-main'].includes(process.env.MYSHOP_MODE||'')) {
          const today=todayYmdInTimezone(tz);
          const shifts=await db.query(`SELECT c.id, to_char(${instantSql('c.opening_time')} AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS') opened,
            to_char(${instantSql('c.closing_time')} AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS') closed,
            c.business_date::text business,c.opening_cash,c.status,c.z_snapshot,c.z_snapshot_version,
            c.closing_cash_expected,c.closing_cash_actual,c.variance_amount,t.name counter,u.username,
            (SELECT sum(CASE WHEN direction='out' THEN -amount ELSE amount END)
              FROM day_cash_transfers WHERE tenant_id=c.tenant_id AND after_shift_id=c.id) transfers
            FROM cashier_shifts c LEFT JOIN shop_terminals t ON t.id=c.terminal_id AND t.tenant_id=c.tenant_id
            LEFT JOIN users u ON u.tenant_id=c.tenant_id AND u.id=c.cashier_id
            WHERE c.tenant_id=$1 AND c.opening_time >= $2 AND c.opening_time < $3 AND (c.status='closed' OR $8::boolean) AND ($4::text IS NULL OR t.branch_id=$4)
            ORDER BY c.opening_time DESC,c.id DESC LIMIT $5 OFFSET $6`,[p.tenantId,start,endExclusive,br||null,lim,off,tz,p.dateFrom<=today && today<=p.dateTo]);
          const rows:ReportQueryResult['rows']=[];
          for(const c of shifts){
            if(c.status==='closed'&&!validClosing(c.z_snapshot,c)){
              rows.push([c.id.slice(0,8).toUpperCase(),c.business||null,c.counter,c.username,c.opened,c.closed,
                'Closed · breakdown unavailable',Number(c.opening_cash),null,null,null,null,null,
                c.closing_cash_expected==null?null:Number(c.closing_cash_expected),Number(c.transfers??0),null,
                c.closing_cash_actual==null?null:Number(c.closing_cash_actual),c.variance_amount==null?null:Number(c.variance_amount)]);
              continue;
            }
            const s=c.status==='closed'?c.z_snapshot.stats:await getShiftService().getShiftStats(p.tenantId,c.id);
            rows.push([c.id.slice(0,8).toUpperCase(),c.business||c.opened.slice(0,10),c.counter,c.username,c.opened,c.closed||'Live through '+today+' '+tz,
              c.status,Number(c.opening_cash),s.cashCollected??null,s.riderCashReceived??null,s.khataCashReceived??null,
              s.drawerRefunds??null,s.pettyCashUsed,s.expectedCash,Number(c.transfers??0),
              s.paymentBreakdown?.filter((x:{method:string})=>!/^rider receipts$/i.test(x.method)).map((x:{method:string,amount:number})=>x.method+' '+Number(x.amount).toFixed(2)).join(', ')||'—',
              c.status==='open'?'Uncounted':c.closing_cash_actual==null?null:Number(c.closing_cash_actual),
              c.status==='open'?'Uncounted':c.variance_amount==null?null:Number(c.variance_amount)]);
          }
          return {columns:['Session','Business date','Counter','Operator','Opened','Cutoff','Status','Opening','Net counter cash',
            'Cash Received from Riders','Khata cash','Cash refunds','Paid out','Expected','After-close transfers','Counter tenders','Counted','Variance'],
            rows,total:rows.length,notes:['Only sessions opened in the selected period. Live X also includes ongoing shifts opened earlier. Openings and expected amounts are separate drawer balances. Transfers after closing affect the next opening only. Hybrid sales appear in branch sales.']};
        }
        const data = await db.query(
          `SELECT payment_method,
                  COUNT(*) FILTER (WHERE correction_status IS DISTINCT FROM 'reversal') AS orders,
                  COALESCE(SUM(grand_total), 0) AS revenue
           FROM shop_sales
           WHERE tenant_id = $1 AND status = 'Completed'
             AND created_at >= $2 AND created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR branch_id = CAST($4 AS TEXT))
           GROUP BY payment_method
           ORDER BY revenue DESC`,
          [p.tenantId, start, endExclusive, br]
        );
        return {
          columns: ['Invoice payment header', 'Orders', 'Invoice revenue'],
          notes:['Header classification only. See Payment Method Summary for retained tender and refunds.'],
          rows: data.map((r: any) => [r.payment_method, Number(r.orders), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'cash_shift/cash-difference-report': {
        const data = await db.query(
          `SELECT to_char(${instantSql('cs.closing_time')} AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS') AS closed,
                  COALESCE(u.username, cs.cashier_id) AS cashier,
                  cs.variance_amount,cs.id,cs.closing_cash_expected,cs.closing_cash_actual,
                  COALESCE(cs.variance_reason, '') AS reason
           FROM cashier_shifts cs
           LEFT JOIN users u ON u.id = cs.cashier_id AND u.tenant_id = cs.tenant_id
           WHERE cs.tenant_id = $1
             AND cs.closing_time >= $2 AND cs.closing_time < $3
             AND cs.variance_amount IS NOT NULL
             AND ABS(cs.variance_amount) >= 0.01
             AND ($6::text IS NULL OR EXISTS (SELECT FROM shop_terminals t WHERE t.id=cs.terminal_id AND t.tenant_id=cs.tenant_id AND t.branch_id=$6))
           ORDER BY ABS(cs.variance_amount) DESC,cs.id
           LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off, br||null,tz]
        );
        return {
          columns: ['Closed', 'Cashier', 'Variance', 'Reason','Session','Expected','Counted','Shortage','Excess'],
          rows: data.map((r: any) => [String(r.closed), r.cashier, Number(r.variance_amount), r.reason,
            String(r.id).slice(0,8).toUpperCase(),r.closing_cash_expected==null?null:Number(r.closing_cash_expected),
            r.closing_cash_actual==null?null:Number(r.closing_cash_actual),Math.max(-r.variance_amount,0),Math.max(+r.variance_amount,0)]),
          total: data.length,
        };
      }
      case 'cash_shift/register-activity': {
        if(hybridReport)return activityReport(db,[p.tenantId,start,endExclusive,br||null,lim,off],false);
        const data = await db.query(
          `SELECT COALESCE(t.name, 'Terminal ' || COALESCE(s.terminal_id, '?')) AS terminal,
                  COUNT(*) FILTER (WHERE s.correction_status IS DISTINCT FROM 'reversal') AS tickets,
                  COALESCE(SUM(s.grand_total), 0) AS revenue
           FROM shop_sales s
           LEFT JOIN shop_terminals t ON t.id = s.terminal_id AND t.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1
             AND s.created_at >= $2 AND s.created_at < $3
             AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))
           GROUP BY s.terminal_id, t.name
           ORDER BY tickets DESC
           LIMIT $5 OFFSET $6`,
          [p.tenantId, start, endExclusive, br, lim, off]
        );
        return {
          columns: ['Terminal', 'Tickets', 'Revenue'],
          rows: data.map((r: any) => [r.terminal, Number(r.tickets), Number(r.revenue)]),
          total: data.length,
        };
      }
      case 'restaurant/kitchen-performance': {
        const isPgK = db.getType() === 'postgres';
        const data = await db.query(
          isPgK
            ? `SELECT mo.order_number,
                      CAST(mo.created_at AS TEXT) AS created,
                      CAST(mo.delivered_at AS TEXT) AS delivered,
                      CASE
                        WHEN mo.delivered_at IS NOT NULL AND mo.created_at IS NOT NULL
                        THEN EXTRACT(EPOCH FROM (mo.delivered_at - mo.created_at)) / 60.0
                        ELSE NULL
                      END AS minutes
               FROM mobile_orders mo
               WHERE mo.tenant_id = $1
                 AND mo.created_at >= $2 AND mo.created_at < $3
                 AND mo.delivered_at IS NOT NULL
               ORDER BY mo.created_at DESC
               LIMIT $4 OFFSET $5`
            : `SELECT mo.order_number,
                      CAST(mo.created_at AS TEXT) AS created,
                      CAST(mo.delivered_at AS TEXT) AS delivered,
                      CASE
                        WHEN mo.delivered_at IS NOT NULL AND mo.created_at IS NOT NULL
                        THEN (julianday(mo.delivered_at) - julianday(mo.created_at)) * 24 * 60
                        ELSE NULL
                      END AS minutes
               FROM mobile_orders mo
               WHERE mo.tenant_id = $1
                 AND mo.created_at >= $2 AND mo.created_at < $3
                 AND mo.delivered_at IS NOT NULL
               ORDER BY mo.created_at DESC
               LIMIT $4 OFFSET $5`,
          [p.tenantId, start, endExclusive, lim, off]
        );
        return {
          columns: ['Order #', 'Created', 'Delivered', 'Lead time (min)'],
          rows: data.map((r: any) => [r.order_number, String(r.created), String(r.delivered), r.minutes == null ? null : Number(r.minutes)]),
          total: data.length,
        };
      }
      case 'restaurant/table-turnover': {
        return {
          columns: ['Notice', 'Detail'],
          rows: [['Not tracked', 'Table/cover timing is not stored in schema; use POS custom fields when added.']],
          total: 1,
        };
      }
      case 'restaurant/rider-performance':
      case 'restaurant/delivery-time-analysis': {
        const isPgD = db.getType() === 'postgres';
        const data = await db.query(
          isPgD
            ? `SELECT (${localDaySql('mo.created_at', tz)})::date AS day,
                      COUNT(*) AS orders,
                      AVG(EXTRACT(EPOCH FROM (mo.delivered_at - mo.created_at)) / 60.0) AS avg_minutes
               FROM mobile_orders mo
               WHERE mo.tenant_id = $1
                 AND mo.created_at >= $2 AND mo.created_at < $3
                 AND mo.delivered_at IS NOT NULL
               GROUP BY 1
               ORDER BY 1`
            : `SELECT date(mo.created_at) AS day,
                      COUNT(*) AS orders,
                      AVG((julianday(mo.delivered_at) - julianday(mo.created_at)) * 24 * 60) AS avg_minutes
               FROM mobile_orders mo
               WHERE mo.tenant_id = $1
                 AND mo.created_at >= $2 AND mo.created_at < $3
                 AND mo.delivered_at IS NOT NULL
               GROUP BY date(mo.created_at)
               ORDER BY 1`,
          [p.tenantId, start, endExclusive]
        );
        return {
          columns: ['Day', 'Orders', 'Avg delivery minutes'],
          rows: data.map((r: any) => [String(r.day), Number(r.orders), Number(r.avg_minutes)]),
          total: data.length,
        };
      }
      case 'restaurant/recipe-consumption': {
        const data = await db.query(
          `SELECT r.title AS recipe,
                  ri.ingredient_name,
                  SUM(ri.quantity) AS qty
           FROM recipe_ingredients ri
           JOIN recipes r ON r.id = ri.recipe_id AND r.tenant_id = ri.tenant_id
           WHERE ri.tenant_id = $1
           GROUP BY r.id, r.title, ri.ingredient_name
           ORDER BY r.title, ri.ingredient_name
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['Recipe', 'Ingredient', 'Qty (catalog)'],
          rows: data.map((r: any) => [r.recipe, r.ingredient_name, Number(r.qty)]),
          total: data.length,
        };
      }
      case 'restaurant/food-cost-analysis': {
        const data = await db.query(
          `SELECT r.title AS recipe,
                  COALESCE(SUM(ri.quantity * COALESCE(p.average_cost, p.cost_price, 0)), 0) AS theoretical_cost
           FROM recipe_ingredients ri
           JOIN recipes r ON r.id = ri.recipe_id AND r.tenant_id = ri.tenant_id
           JOIN shop_products p ON p.id = ri.product_id AND p.tenant_id = ri.tenant_id
           WHERE ri.tenant_id = $1
           GROUP BY r.id, r.title
           ORDER BY theoretical_cost DESC
           LIMIT $2 OFFSET $3`,
          [p.tenantId, lim, off]
        );
        return {
          columns: ['Recipe', 'Theoretical ingredient cost'],
          rows: data.map((r: any) => [r.recipe, Number(r.theoretical_cost)]),
          total: data.length,
        };
      }
      default:
        return stub(entry.title);
    }
  }
}

export async function reportSnapshot(category:string,slug:string,p:ReportQueryParams,cancelled=()=>false){
  return getDatabaseService().reportSnapshot(p.tenantId,()=>completeReport(slug,500,
    offset=>runReportDataQuery(category,slug,{...p,limit:500,offset}),cancelled));
}

export function resultToCsv(result: ReportQueryResult): string {
  const esc = (v: string | number | null) => {
    const text = String(v ?? '');
    const s = typeof v==='string' && /^[\s]*[=+@-]/.test(text) ? "'"+text : text;
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  if(['Notice','Error'].includes(result.columns[0]))throw Error('No exportable report');
  const lines = [result.columns.map(esc).join(',')];
  for (const row of result.rows) {
    lines.push(row.map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\n');
}
