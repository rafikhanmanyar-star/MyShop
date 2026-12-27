-- CB-1 (SQLite dev path): same table as the Postgres file, without RLS. The corrections engine is PostgreSQL-only.
CREATE TABLE IF NOT EXISTS cogs_adjustment_allocations (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    adjustment_id TEXT NOT NULL REFERENCES cogs_adjustments(id) ON DELETE CASCADE,
    branch_id TEXT,
    sale_item_id TEXT,
    batch_id TEXT,
    unit_cost_difference REAL,
    quantity REAL NOT NULL,
    amount REAL NOT NULL,
    basis TEXT NOT NULL,
    reason TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_cogs_alloc_adjustment ON cogs_adjustment_allocations (tenant_id, adjustment_id);
CREATE INDEX IF NOT EXISTS idx_cogs_alloc_branch ON cogs_adjustment_allocations (tenant_id, branch_id);

INSERT INTO cogs_adjustment_allocations (tenant_id, adjustment_id, branch_id, sale_item_id, quantity, amount, basis, reason)
SELECT a.tenant_id, a.id, NULL, NULL, a.quantity, a.amount, 'unallocated',
       'Posted before branch attribution (migration 094): the sales that consumed these units at the time cannot be established reliably.'
FROM cogs_adjustments a
WHERE NOT EXISTS (SELECT 1 FROM cogs_adjustment_allocations x WHERE x.adjustment_id = a.id);
