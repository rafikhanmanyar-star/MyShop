-- WP-17b: sale and sales-return corrections (plan docs/revamp/plans/WP-17b-PLAN.md §5).
-- Additive. The only behaviour change for ordinary rows is the sign rule (17a §R.3): ordinary amounts stay
-- positive, negatives only on linked reversal rows. Existing rows that break it are flagged
-- sign_exempt_legacy (new column; no existing value is changed). Run server/scripts/wp17-sign-audit.sql first.

-- ── Correction links on sales and returns ──────────────────────────────────────────────────────
ALTER TABLE shop_sales
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    -- On a mirror: the shift of the document it reverses (the mirror's own shift_id is where it posts).
    ADD COLUMN IF NOT EXISTS original_shift_id TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE shop_sale_items
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE shop_sales_returns
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    ADD COLUMN IF NOT EXISTS original_shift_id TEXT,
    -- Recorded from now on only from a server-side identity (Simple: this computer's open shift).
    ADD COLUMN IF NOT EXISTS shift_id TEXT REFERENCES cashier_shifts(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS terminal_id TEXT,
    -- Loyalty points the return took back (written from now on; older returns recompute the formula).
    ADD COLUMN IF NOT EXISTS loyalty_points_reversed INTEGER,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE shop_sales_return_items
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_shop_sales_returns_shift ON shop_sales_returns (tenant_id, shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shop_sales_correction ON shop_sales (tenant_id, correction_status) WHERE correction_status IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shop_sales_returns_correction ON shop_sales_returns (tenant_id, correction_status) WHERE correction_status IS NOT NULL;

DO $$
DECLARE t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['shop_sales', 'shop_sales_returns'] LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS ck_%s_correction_status', t, t);
        EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT ck_%s_correction_status CHECK (correction_status IS NULL OR correction_status IN (''reversed'', ''corrected'', ''reversal'', ''correction''))',
            t, t);
    END LOOP;

    -- reverses_id points to a row of the same table in the same tenant; at most one reversal per original.
    FOREACH t IN ARRAY ARRAY['shop_sales', 'shop_sale_items', 'shop_sales_returns', 'shop_sales_return_items'] LOOP
        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS ux_%s_tenant_id ON %I (tenant_id, id)', t, t);
        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS ux_%s_reverses ON %I (tenant_id, reverses_id) WHERE reverses_id IS NOT NULL', t, t);
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS fk_%s_reverses', t, t);
        EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT fk_%s_reverses FOREIGN KEY (tenant_id, reverses_id) REFERENCES %I (tenant_id, id)',
            t, t, t);
    END LOOP;
END $$;

-- ── Sign rules. Flag legacy rows first, then add fully validated constraints. ─────────────────
UPDATE shop_sales SET sign_exempt_legacy = TRUE
 WHERE NOT (subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0 AND COALESCE(discount_total, 0) >= 0);
UPDATE shop_sale_items SET sign_exempt_legacy = TRUE
 WHERE NOT (quantity > 0 AND unit_price >= 0 AND subtotal >= 0);
UPDATE shop_sales_returns SET sign_exempt_legacy = TRUE WHERE NOT (total_return_amount > 0);
UPDATE shop_sales_return_items SET sign_exempt_legacy = TRUE WHERE NOT (quantity > 0 AND total_price >= 0);

ALTER TABLE shop_sales DROP CONSTRAINT IF EXISTS ck_shop_sales_sign;
ALTER TABLE shop_sales ADD CONSTRAINT ck_shop_sales_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0 AND COALESCE(discount_total, 0) >= 0)
    OR (reverses_id IS NOT NULL AND subtotal <= 0 AND tax_total <= 0 AND grand_total <= 0 AND COALESCE(discount_total, 0) <= 0)
);
ALTER TABLE shop_sale_items DROP CONSTRAINT IF EXISTS ck_shop_sale_items_sign;
ALTER TABLE shop_sale_items ADD CONSTRAINT ck_shop_sale_items_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND quantity > 0 AND unit_price >= 0 AND subtotal >= 0)
    OR (reverses_id IS NOT NULL AND quantity < 0 AND unit_price >= 0 AND subtotal <= 0)
);
ALTER TABLE shop_sales_returns DROP CONSTRAINT IF EXISTS ck_shop_sales_returns_sign;
ALTER TABLE shop_sales_returns ADD CONSTRAINT ck_shop_sales_returns_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND total_return_amount > 0)
    OR (reverses_id IS NOT NULL AND total_return_amount < 0)
);
-- The old quantity > 0 check would block the negative mirror lines; it is replaced by the combined rule.
ALTER TABLE shop_sales_return_items DROP CONSTRAINT IF EXISTS shop_sales_return_items_quantity_check;
ALTER TABLE shop_sales_return_items DROP CONSTRAINT IF EXISTS ck_shop_sales_return_items_sign;
ALTER TABLE shop_sales_return_items ADD CONSTRAINT ck_shop_sales_return_items_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND quantity > 0 AND total_price >= 0)
    OR (reverses_id IS NOT NULL AND quantity < 0 AND total_price <= 0)
);

-- ── Batches each sale line was taken from (recorded by createSale from now on; changes nothing) ─
CREATE TABLE IF NOT EXISTS sale_batch_allocations (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    sale_item_id TEXT NOT NULL REFERENCES shop_sale_items(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL REFERENCES inventory_batches(id) ON DELETE RESTRICT,
    warehouse_id TEXT NOT NULL,
    quantity NUMERIC(15, 3) NOT NULL CHECK (quantity > 0),
    unit_cost NUMERIC(15, 4) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sale_batch_allocations_item ON sale_batch_allocations (tenant_id, sale_item_id);

-- ── Z-slip figures stored at close (plan §6) ─────────────────────────────────────────────────
ALTER TABLE cashier_shifts
    -- json, not jsonb: the stored text (and its key order) is served back byte for byte.
    ADD COLUMN IF NOT EXISTS z_snapshot JSON,
    ADD COLUMN IF NOT EXISTS z_snapshot_version INTEGER,
    ADD COLUMN IF NOT EXISTS z_snapshot_at TIMESTAMPTZ;

-- Return-reversal COGS adjustments carry the return's branch (auditable attribution; CB-1 for bills stays open).
ALTER TABLE cogs_adjustments ADD COLUMN IF NOT EXISTS branch_id TEXT;

DO $$
BEGIN
    ALTER TABLE sale_batch_allocations ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON sale_batch_allocations;
    CREATE POLICY tenant_isolation ON sale_batch_allocations FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on sale_batch_allocations: %', SQLERRM;
END $$;
