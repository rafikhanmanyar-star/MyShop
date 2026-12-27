-- WP-17a: corrections engine (reverse / edit posted documents without deleting them).
-- Additive: new columns, new tables, new indexes. The only behaviour change for ordinary rows is the
-- sign rule (plan §R.3): ordinary amounts stay positive, negatives only on linked reversal rows.
-- Existing rows that already break the positive rule are flagged sign_exempt_legacy (new column; no
-- existing value is changed) so they stay usable. Run server/scripts/wp17-sign-audit.sql first to see them.

-- ── Correction links on the 17a document tables ────────────────────────────────────────────────
ALTER TABLE purchase_bills
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_from_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_to_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    ADD COLUMN IF NOT EXISTS warehouse_id TEXT,
    ADD COLUMN IF NOT EXISTS created_by TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE purchase_bill_items
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS prev_average_cost NUMERIC,
    ADD COLUMN IF NOT EXISTS prev_cost_price NUMERIC,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE supplier_payments
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_from_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_to_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    -- Recorded from now on: the chart account credited and the shop_bank_accounts row whose balance moved.
    ADD COLUMN IF NOT EXISTS credit_account_id TEXT,
    ADD COLUMN IF NOT EXISTS balance_account_id TEXT,
    ADD COLUMN IF NOT EXISTS created_by TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE purchase_bill_payments
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE expenses
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_from_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_to_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    ADD COLUMN IF NOT EXISTS sign_exempt_legacy BOOLEAN NOT NULL DEFAULT FALSE;

-- Khata mirrors use the opposite type with a positive amount, so khata_ledger keeps amount > 0.
ALTER TABLE khata_ledger
    ADD COLUMN IF NOT EXISTS correction_status TEXT,
    ADD COLUMN IF NOT EXISTS reverses_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_from_id TEXT,
    ADD COLUMN IF NOT EXISTS corrected_to_id TEXT,
    ADD COLUMN IF NOT EXISTS correction_reason TEXT,
    ADD COLUMN IF NOT EXISTS corrected_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correction_request_id TEXT,
    -- Recorded from now on by receivePayment: one id per payment, its journal and deposit account.
    ADD COLUMN IF NOT EXISTS payment_group_id TEXT,
    ADD COLUMN IF NOT EXISTS journal_entry_id TEXT,
    ADD COLUMN IF NOT EXISTS bank_account_id TEXT,
    ADD COLUMN IF NOT EXISTS created_by TEXT,
    -- 'manual' for hand-entered debits (WP-09); NULL for sale / mobile-order / payment rows.
    ADD COLUMN IF NOT EXISTS entry_source TEXT;

ALTER TABLE journal_entries
    ADD COLUMN IF NOT EXISTS reverses_journal_id TEXT,
    ADD COLUMN IF NOT EXISTS reversed_by_journal_id TEXT;

CREATE INDEX IF NOT EXISTS idx_journal_entries_source ON journal_entries (tenant_id, source_module, source_id);
CREATE INDEX IF NOT EXISTS idx_khata_ledger_payment_group ON khata_ledger (tenant_id, payment_group_id) WHERE payment_group_id IS NOT NULL;

DO $$
DECLARE t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['purchase_bills', 'supplier_payments', 'expenses', 'khata_ledger'] LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS ck_%s_correction_status', t, t);
        EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT ck_%s_correction_status CHECK (correction_status IS NULL OR correction_status IN (''reversed'', ''corrected'', ''reversal'', ''correction''))',
            t, t);
    END LOOP;

    -- reverses_id points to a row of the same table in the same tenant; at most one reversal per original.
    FOREACH t IN ARRAY ARRAY['purchase_bills', 'purchase_bill_items', 'supplier_payments', 'purchase_bill_payments', 'expenses', 'khata_ledger'] LOOP
        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS ux_%s_tenant_id ON %I (tenant_id, id)', t, t);
        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS ux_%s_reverses ON %I (tenant_id, reverses_id) WHERE reverses_id IS NOT NULL', t, t);
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS fk_%s_reverses', t, t);
        EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT fk_%s_reverses FOREIGN KEY (tenant_id, reverses_id) REFERENCES %I (tenant_id, id)',
            t, t, t);
    END LOOP;
END $$;

-- ── Sign rules (plan §R.3). Flag legacy rows first, then add fully validated constraints. ───────
UPDATE purchase_bills SET sign_exempt_legacy = TRUE
 WHERE NOT (subtotal >= 0 AND tax_total >= 0 AND total_amount >= 0);
UPDATE purchase_bill_items SET sign_exempt_legacy = TRUE
 WHERE NOT (quantity > 0 AND unit_cost >= 0 AND subtotal >= 0 AND COALESCE(tax_amount, 0) >= 0);
UPDATE supplier_payments SET sign_exempt_legacy = TRUE WHERE NOT (amount > 0);
UPDATE purchase_bill_payments SET sign_exempt_legacy = TRUE WHERE NOT (amount > 0);
UPDATE expenses SET sign_exempt_legacy = TRUE WHERE NOT (amount > 0 AND COALESCE(tax_amount, 0) >= 0);

ALTER TABLE purchase_bills DROP CONSTRAINT IF EXISTS ck_purchase_bills_sign;
ALTER TABLE purchase_bills ADD CONSTRAINT ck_purchase_bills_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND subtotal >= 0 AND tax_total >= 0 AND total_amount >= 0)
    OR (reverses_id IS NOT NULL AND subtotal <= 0 AND tax_total <= 0 AND total_amount <= 0)
);
ALTER TABLE purchase_bill_items DROP CONSTRAINT IF EXISTS ck_purchase_bill_items_sign;
ALTER TABLE purchase_bill_items ADD CONSTRAINT ck_purchase_bill_items_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND quantity > 0 AND unit_cost >= 0 AND subtotal >= 0 AND COALESCE(tax_amount, 0) >= 0)
    OR (reverses_id IS NOT NULL AND quantity < 0 AND unit_cost >= 0 AND subtotal <= 0 AND COALESCE(tax_amount, 0) <= 0)
);
ALTER TABLE supplier_payments DROP CONSTRAINT IF EXISTS ck_supplier_payments_sign;
ALTER TABLE supplier_payments ADD CONSTRAINT ck_supplier_payments_sign CHECK (
    sign_exempt_legacy OR (reverses_id IS NULL AND amount > 0) OR (reverses_id IS NOT NULL AND amount < 0)
);
ALTER TABLE purchase_bill_payments DROP CONSTRAINT IF EXISTS ck_purchase_bill_payments_sign;
ALTER TABLE purchase_bill_payments ADD CONSTRAINT ck_purchase_bill_payments_sign CHECK (
    sign_exempt_legacy OR (reverses_id IS NULL AND amount > 0) OR (reverses_id IS NOT NULL AND amount < 0)
);
-- expenses.amount > 0 is replaced by the same rule plus linked negative reversals (no weakening for ordinary rows).
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_amount_check;
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS ck_expenses_sign;
ALTER TABLE expenses ADD CONSTRAINT ck_expenses_sign CHECK (
    sign_exempt_legacy
    OR (reverses_id IS NULL AND amount > 0 AND COALESCE(tax_amount, 0) >= 0)
    OR (reverses_id IS NOT NULL AND amount < 0 AND COALESCE(tax_amount, 0) <= 0)
);

-- ── Engine tables ───────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS document_counters (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    next_value BIGINT NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE IF NOT EXISTS correction_requests (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('reverse', 'edit')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected', 'expired')),
    reason TEXT NOT NULL,
    payload JSONB,
    preview JSONB,
    preview_hash TEXT,
    requested_by TEXT NOT NULL,
    requested_by_name TEXT,
    requested_role TEXT,
    terminal_id TEXT,
    shift_id TEXT,
    approver_id TEXT,
    approver_name TEXT,
    decision_reason TEXT,
    decided_at TIMESTAMPTZ,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_correction_requests_key ON correction_requests (tenant_id, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_correction_requests_one_pending
    ON correction_requests (tenant_id, entity, entity_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_correction_requests_status ON correction_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_correction_requests_requester ON correction_requests (tenant_id, requested_by, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    actor_role TEXT,
    approver_id TEXT,
    approver_name TEXT,
    terminal_id TEXT,
    request_id TEXT,
    reason TEXT,
    before JSONB,
    after JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log (tenant_id, entity, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_request ON audit_log (tenant_id, request_id) WHERE request_id IS NOT NULL;

-- Cost-of-goods-sold adjustments from bill corrections (units already sold re-costed from other stock, or carried
-- over to the corrected bill at its cost). One row per product and warehouse; Σ amount = the COGS lines of the
-- reversal journal. The sale-line profit reports (daily net profit, COGS by SKU, inventory turns) add these, so
-- they agree with the GL. No rows exist until a correction posts one, so reports without corrections are unchanged.
CREATE TABLE IF NOT EXISTS cogs_adjustments (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    warehouse_id TEXT,
    quantity NUMERIC(15, 3) NOT NULL,
    amount NUMERIC(15, 2) NOT NULL,
    source_entity TEXT NOT NULL,
    source_id TEXT NOT NULL,
    reversal_id TEXT,
    journal_entry_id TEXT,
    correction_request_id TEXT,
    posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cogs_adjustments_posted ON cogs_adjustments (tenant_id, posted_at);

DO $$
DECLARE t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['document_counters', 'correction_requests', 'audit_log', 'cogs_adjustments'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
        EXECUTE format(
            'CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id())',
            t);
    END LOOP;
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on WP-17 tables: %', SQLERRM;
END $$;
