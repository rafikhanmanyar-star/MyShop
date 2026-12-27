/**
 * Report definitions for sale and return corrections (WP-17b plan §R.4, §R.6), shared by every reader:
 *   - Gross activity: original sales and returns on their historical day (a later-reversed one still counts
 *     there). Transaction counts are gross activity; a reversal mirror is never counted as a sale or return.
 *   - Corrections: the reversal mirrors (correction_status = 'reversal'), on their posting day, with their value.
 *   - Net financial totals: the ordinary figure computed exactly as before, plus the correction effect, which
 *     is never clamped. When a period has no correction, every figure equals what the reader always produced.
 */
export const GROSS_SALE_SQL = (alias = ''): string => `${alias ? `${alias}.` : ''}correction_status IS DISTINCT FROM 'reversal'`;
export const MIRROR_SQL = (alias = ''): string => `${alias ? `${alias}.` : ''}correction_status = 'reversal'`;

export interface CorrectionActivity {
  count: number;
  salesCount: number;
  returnsCount: number;
  /** Σ grand_total of sale reversal mirrors (negative). */
  salesValue: number;
  /** Σ total_return_amount of return reversal mirrors (negative). */
  returnsValue: number;
  /** Effect on net sales: salesValue − returnsValue. */
  netEffect: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Corrections posted in [start, end) (timestamps), optionally for one branch. */
export async function correctionActivity(
  db: { query: (sql: string, p?: any[]) => Promise<any[]> },
  tenantId: string,
  start: string,
  end: string,
  branchId?: string | null,
  /** Compare the bounds as timestamptz, as the daily report does; the report runner compares them as it always has. */
  opts: { timestamptz?: boolean } = {}
): Promise<CorrectionActivity> {
  const br = branchId ? 'AND branch_id = $4' : '';
  const c = opts.timestamptz ? '::timestamptz' : '';
  const params = branchId ? [tenantId, start, end, branchId] : [tenantId, start, end];
  const s = (await db.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(grand_total), 0) AS v FROM shop_sales
     WHERE tenant_id = $1 AND ${MIRROR_SQL()} AND created_at >= $2${c} AND created_at < $3${c} ${br}`,
    params
  ))[0];
  const r = (await db.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(total_return_amount), 0) AS v FROM shop_sales_returns
     WHERE tenant_id = $1 AND ${MIRROR_SQL()} AND return_date >= $2${c} AND return_date < $3${c} ${br}`,
    params
  ))[0];
  const salesCount = Number(s?.n || 0);
  const returnsCount = Number(r?.n || 0);
  const salesValue = r2(Number(s?.v || 0));
  const returnsValue = r2(Number(r?.v || 0));
  return { count: salesCount + returnsCount, salesCount, returnsCount, salesValue, returnsValue, netEffect: r2(salesValue - returnsValue) };
}

/**
 * Net sales: `Math.max(0, gross − returns)` as before when there is no correction; otherwise the ordinary part
 * (mirrors taken out) keeps today's rule and the correction effect is added unclamped. `gross` and `returns`
 * are the totals including mirrors, as the readers sum them.
 */
export function netWithCorrections(gross: number, returns: number, c: Pick<CorrectionActivity, 'salesValue' | 'returnsValue'>): number {
  if (!c.salesValue && !c.returnsValue) return Math.max(0, gross - returns);
  return Math.max(0, gross - c.salesValue - (returns - c.returnsValue)) + (c.salesValue - c.returnsValue);
}

export function correctionsNote(c: CorrectionActivity): string {
  const money = (v: number) => `Rs ${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  return `Includes ${c.count} correction${c.count === 1 ? '' : 's'} posted in this period: ${c.salesCount} sale reversal${c.salesCount === 1 ? '' : 's'} (−${money(c.salesValue)}) and ${c.returnsCount} return reversal${c.returnsCount === 1 ? '' : 's'} (+${money(c.returnsValue)}). Order counts are original activity only; corrections are shown on the day they were posted.`;
}
