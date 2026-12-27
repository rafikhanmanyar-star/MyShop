-- WP-17a (SQLite dev path): same columns and tables as the Postgres file, without constraints, RLS or
-- legacy flagging. The corrections engine is PostgreSQL-only (it answers 409 on SQLite), so the sign
-- rules are not needed here; the columns keep both schemas the same shape.

ALTER TABLE purchase_bills ADD COLUMN correction_status TEXT;
ALTER TABLE purchase_bills ADD COLUMN reverses_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN reversed_by_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN corrected_from_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN corrected_to_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN correction_reason TEXT;
ALTER TABLE purchase_bills ADD COLUMN corrected_by TEXT;
ALTER TABLE purchase_bills ADD COLUMN approved_by TEXT;
ALTER TABLE purchase_bills ADD COLUMN approved_at DATETIME;
ALTER TABLE purchase_bills ADD COLUMN correction_request_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN warehouse_id TEXT;
ALTER TABLE purchase_bills ADD COLUMN created_by TEXT;
ALTER TABLE purchase_bills ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE purchase_bill_items ADD COLUMN reverses_id TEXT;
ALTER TABLE purchase_bill_items ADD COLUMN prev_average_cost NUMERIC;
ALTER TABLE purchase_bill_items ADD COLUMN prev_cost_price NUMERIC;
ALTER TABLE purchase_bill_items ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE supplier_payments ADD COLUMN correction_status TEXT;
ALTER TABLE supplier_payments ADD COLUMN reverses_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN reversed_by_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN corrected_from_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN corrected_to_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN correction_reason TEXT;
ALTER TABLE supplier_payments ADD COLUMN corrected_by TEXT;
ALTER TABLE supplier_payments ADD COLUMN approved_by TEXT;
ALTER TABLE supplier_payments ADD COLUMN approved_at DATETIME;
ALTER TABLE supplier_payments ADD COLUMN correction_request_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN credit_account_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN balance_account_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN created_by TEXT;
ALTER TABLE supplier_payments ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE purchase_bill_payments ADD COLUMN reverses_id TEXT;
ALTER TABLE purchase_bill_payments ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE expenses ADD COLUMN correction_status TEXT;
ALTER TABLE expenses ADD COLUMN reverses_id TEXT;
ALTER TABLE expenses ADD COLUMN reversed_by_id TEXT;
ALTER TABLE expenses ADD COLUMN corrected_from_id TEXT;
ALTER TABLE expenses ADD COLUMN corrected_to_id TEXT;
ALTER TABLE expenses ADD COLUMN correction_reason TEXT;
ALTER TABLE expenses ADD COLUMN corrected_by TEXT;
ALTER TABLE expenses ADD COLUMN approved_by TEXT;
ALTER TABLE expenses ADD COLUMN approved_at DATETIME;
ALTER TABLE expenses ADD COLUMN correction_request_id TEXT;
ALTER TABLE expenses ADD COLUMN sign_exempt_legacy INTEGER NOT NULL DEFAULT 0;

ALTER TABLE khata_ledger ADD COLUMN correction_status TEXT;
ALTER TABLE khata_ledger ADD COLUMN reverses_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN reversed_by_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN corrected_from_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN corrected_to_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN correction_reason TEXT;
ALTER TABLE khata_ledger ADD COLUMN corrected_by TEXT;
ALTER TABLE khata_ledger ADD COLUMN approved_by TEXT;
ALTER TABLE khata_ledger ADD COLUMN approved_at DATETIME;
ALTER TABLE khata_ledger ADD COLUMN correction_request_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN payment_group_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN journal_entry_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN bank_account_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN created_by TEXT;
ALTER TABLE khata_ledger ADD COLUMN entry_source TEXT;

ALTER TABLE journal_entries ADD COLUMN reverses_journal_id TEXT;
ALTER TABLE journal_entries ADD COLUMN reversed_by_journal_id TEXT;

CREATE INDEX IF NOT EXISTS idx_journal_entries_source ON journal_entries (tenant_id, source_module, source_id);

CREATE TABLE IF NOT EXISTS document_counters (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    next_value INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE IF NOT EXISTS correction_requests (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL,
    payload TEXT,
    preview TEXT,
    preview_hash TEXT,
    requested_by TEXT NOT NULL,
    requested_by_name TEXT,
    requested_role TEXT,
    terminal_id TEXT,
    shift_id TEXT,
    approver_id TEXT,
    approver_name TEXT,
    decision_reason TEXT,
    decided_at DATETIME,
    result TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_correction_requests_key ON correction_requests (tenant_id, idempotency_key);

CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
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
    before TEXT,
    after TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log (tenant_id, entity, entity_id, created_at);

-- Cost-of-goods-sold adjustments from bill corrections (units already sold re-costed); read by the sale-line profit reports.
CREATE TABLE IF NOT EXISTS cogs_adjustments (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    warehouse_id TEXT,
    quantity REAL NOT NULL,
    amount REAL NOT NULL,
    source_entity TEXT NOT NULL,
    source_id TEXT NOT NULL,
    reversal_id TEXT,
    journal_entry_id TEXT,
    correction_request_id TEXT,
    posted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_cogs_adjustments_posted ON cogs_adjustments (tenant_id, posted_at);
