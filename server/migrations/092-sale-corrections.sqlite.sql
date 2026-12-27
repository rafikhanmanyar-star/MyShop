-- WP-17b (SQLite dev path): same columns and tables as the Postgres file, without constraints, RLS or
-- legacy flagging. The corrections engine is PostgreSQL-only (it answers 409 on SQLite).

ALTER TABLE shop_sales ADD COLUMN correction_status TEXT;
ALTER TABLE shop_sales ADD COLUMN reverses_id TEXT;
ALTER TABLE shop_sales ADD COLUMN reversed_by_id TEXT;
ALTER TABLE shop_sales ADD COLUMN correction_reason TEXT;
ALTER TABLE shop_sales ADD COLUMN corrected_by TEXT;
ALTER TABLE shop_sales ADD COLUMN approved_by TEXT;
ALTER TABLE shop_sales ADD COLUMN approved_at DATETIME;
ALTER TABLE shop_sales ADD COLUMN correction_request_id TEXT;
ALTER TABLE shop_sales ADD COLUMN original_shift_id TEXT;
ALTER TABLE shop_sales ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE shop_sale_items ADD COLUMN reverses_id TEXT;
ALTER TABLE shop_sale_items ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE shop_sales_returns ADD COLUMN correction_status TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN reverses_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN reversed_by_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN correction_reason TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN corrected_by TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN approved_by TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN approved_at DATETIME;
ALTER TABLE shop_sales_returns ADD COLUMN correction_request_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN original_shift_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN shift_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN terminal_id TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN loyalty_points_reversed INTEGER;
ALTER TABLE shop_sales_returns ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE shop_sales_return_items ADD COLUMN reverses_id TEXT;
ALTER TABLE shop_sales_return_items ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sale_batch_allocations (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    sale_item_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    warehouse_id TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit_cost REAL NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sale_batch_allocations_item ON sale_batch_allocations (tenant_id, sale_item_id);

ALTER TABLE cashier_shifts ADD COLUMN z_snapshot TEXT;
ALTER TABLE cashier_shifts ADD COLUMN z_snapshot_version INTEGER;
ALTER TABLE cashier_shifts ADD COLUMN z_snapshot_at DATETIME;

ALTER TABLE cogs_adjustments ADD COLUMN branch_id TEXT;
