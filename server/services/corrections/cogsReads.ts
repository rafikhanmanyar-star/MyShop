/**
 * CB-1: correction COGS in report views (migration 094, cogsAttribution.ts).
 *   - all branches: Σ cogs_adjustments.amount (what the GL COGS lines of the corrections carry);
 *   - branch B: Σ allocation rows with branch_id = B;
 *   - not attributed to any branch: all − Σ rows with a branch. It is computed from the adjustments themselves,
 *     so an adjustment with no allocation rows at all still counts as not attributed, never as a branch's.
 * Σ branches + not attributed = all branches, for every product and period.
 * Bounds: `$2`/`$3` compare with posted_at (timestamptz); callers pass instants or the storage wall clock.
 */
type Db = { query: (sql: string, params?: any[]) => Promise<any[]> };

export interface CorrectionCogs {
  /** All branches (= the GL COGS lines of the corrections in the period). */
  total: number;
  /** In no branch: units consumed without a recorded sale line, sales without a branch, or posted before 094. */
  unallocated: number;
  /** The requested branch's share (equals `total` when no branch is asked for). */
  branch: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export async function correctionCogs(db: Db, tenantId: string, start: string, end: string, branchId: string | null): Promise<CorrectionCogs> {
  const rows = await db.query(
    `SELECT COALESCE(SUM(a.amount), 0) AS total,
            COALESCE((SELECT SUM(x.amount) FROM cogs_adjustment_allocations x JOIN cogs_adjustments y ON y.id = x.adjustment_id AND y.tenant_id = x.tenant_id
                      WHERE x.tenant_id = $1 AND x.branch_id IS NOT NULL AND y.posted_at >= $2 AND y.posted_at < $3), 0) AS attributed,
            COALESCE((SELECT SUM(x.amount) FROM cogs_adjustment_allocations x JOIN cogs_adjustments y ON y.id = x.adjustment_id AND y.tenant_id = x.tenant_id
                      WHERE x.tenant_id = $1 AND x.branch_id = $4 AND y.posted_at >= $2 AND y.posted_at < $3), 0) AS branch
     FROM cogs_adjustments a
     WHERE a.tenant_id = $1 AND a.posted_at >= $2 AND a.posted_at < $3`,
    [tenantId, start, end, branchId ?? '']
  );
  const total = r2(Number(rows[0]?.total ?? 0));
  const attributed = r2(Number(rows[0]?.attributed ?? 0));
  return { total, unallocated: r2(total - attributed), branch: branchId ? r2(Number(rows[0]?.branch ?? 0)) : total };
}

/** Per product: the all-branches amount, the branch's share, and the part in no branch. */
export async function correctionCogsByProduct(
  db: Db,
  tenantId: string,
  start: string,
  end: string,
  branchId: string | null
): Promise<Map<string, { sku: string; total: number; branch: number; unallocated: number }>> {
  const rows = await db.query(
    `SELECT a.product_id, p.sku, SUM(a.amount) AS total,
            COALESCE(SUM((SELECT SUM(x.amount) FROM cogs_adjustment_allocations x WHERE x.adjustment_id = a.id AND x.tenant_id = a.tenant_id AND x.branch_id IS NOT NULL)), 0) AS attributed,
            COALESCE(SUM((SELECT SUM(x.amount) FROM cogs_adjustment_allocations x WHERE x.adjustment_id = a.id AND x.tenant_id = a.tenant_id AND x.branch_id = $4)), 0) AS branch
     FROM cogs_adjustments a
     JOIN shop_products p ON p.id = a.product_id AND p.tenant_id = a.tenant_id
     WHERE a.tenant_id = $1 AND a.posted_at >= $2 AND a.posted_at < $3
     GROUP BY a.product_id, p.sku`,
    [tenantId, start, end, branchId ?? '']
  );
  return new Map(
    rows.map((r: any) => {
      const total = r2(Number(r.total));
      return [String(r.product_id), { sku: String(r.sku), total, branch: branchId ? r2(Number(r.branch)) : total, unallocated: r2(total - Number(r.attributed)) }];
    })
  );
}

const rs = (n: number) => `Rs ${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** The note a branch or all-branches view carries when correction COGS in the period is not attributed. */
export function unallocatedCogsNote(c: { unallocated: number }, branchView: boolean): string | null {
  if (Math.abs(c.unallocated) < 0.005) return null;
  const sign = c.unallocated < 0 ? '−' : '';
  return branchView
    ? `${sign}${rs(c.unallocated)} of correction cost adjustments in this period is not attributed to any branch, so it is not in this branch's figures. It is in the all-branches view.`
    : `${sign}${rs(c.unallocated)} of the correction cost adjustments included here is not attributed to any branch, so branch views add up to this total less that amount.`;
}
