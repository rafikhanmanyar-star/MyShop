-- CB-1 (tracker §5): branch attribution of correction COGS adjustments.
-- A cogs_adjustments row re-costs consumed units of one or more batches. When it is posted, each batch is
-- attributed on its own evidence (owner decision D1): if all its consumed units were re-costed at the same unit
-- cost difference, each sale line that consumed q of them (sale_batch_allocations, recorded from 092 on) gets
-- q × that difference, to its sale's branch. A batch re-costed at different differences, units consumed any other
-- way (sales from before 092, write-offs, other corrections' replacements) and lines of sales without a branch
-- are recorded explicitly with branch_id NULL and a reason: they are in the all-branches figures and in no branch.
-- Σ allocation.amount = adjustment.amount.
CREATE TABLE IF NOT EXISTS cogs_adjustment_allocations (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    adjustment_id TEXT NOT NULL REFERENCES cogs_adjustments(id) ON DELETE CASCADE,
    branch_id TEXT,
    sale_item_id TEXT,
    batch_id TEXT,
    unit_cost_difference NUMERIC(18, 6),
    quantity NUMERIC(15, 3) NOT NULL,
    amount NUMERIC(15, 2) NOT NULL,
    basis TEXT NOT NULL CHECK (basis IN ('sale_line', 'unallocated')),
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (basis = 'sale_line' OR (branch_id IS NULL AND reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_cogs_alloc_adjustment ON cogs_adjustment_allocations (tenant_id, adjustment_id);
CREATE INDEX IF NOT EXISTS idx_cogs_alloc_branch ON cogs_adjustment_allocations (tenant_id, branch_id);

-- Adjustments posted before this migration: which sales consumed their units at the time cannot be established
-- reliably now (later sales, reversals and returns have changed the batches), so they are recorded as unallocated.
-- No existing value is changed.
INSERT INTO cogs_adjustment_allocations (tenant_id, adjustment_id, branch_id, sale_item_id, quantity, amount, basis, reason)
SELECT a.tenant_id, a.id, NULL, NULL, a.quantity, a.amount, 'unallocated',
       'Posted before branch attribution (migration 094): the sales that consumed these units at the time cannot be established reliably.'
FROM cogs_adjustments a
WHERE NOT EXISTS (SELECT 1 FROM cogs_adjustment_allocations x WHERE x.adjustment_id = a.id);

DO $$
BEGIN
    ALTER TABLE cogs_adjustment_allocations ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON cogs_adjustment_allocations;
    CREATE POLICY tenant_isolation ON cogs_adjustment_allocations FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on cogs_adjustment_allocations: %', SQLERRM;
END $$;
