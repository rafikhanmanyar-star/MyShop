-- Opening cash in the books (owner direction 2026-09-29). The counted float is NOT journaled every day. Two owner
-- actions instead, each with its own journal against Opening Balance Equity (31005):
--  * a one-time opening balance for a NEW shop (no cash posted yet): Dr Cash on Hand / Dr Cash in Safe;
--  * an owner-reviewed cash reconciliation for an EXISTING shop: counted cash vs the books, previewed first, posted
--    only when the owner confirms that exact preview.
-- This migration only adds the tables. It posts nothing and changes no existing row (no shop, and not the UAT, gets an
-- adjustment by itself). Closed Z-slips and historical transactions are untouched.
CREATE TABLE IF NOT EXISTS cash_opening_balances (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
    drawer_amount DECIMAL(15, 2) NOT NULL CHECK (drawer_amount >= 0),
    safe_amount DECIMAL(15, 2) NOT NULL CHECK (safe_amount >= 0),
    note TEXT,
    journal_entry_id TEXT,
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS cash_reconciliations (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    counted_drawer DECIMAL(15, 2) NOT NULL,
    counted_safe DECIMAL(15, 2) NOT NULL,
    books_drawer DECIMAL(15, 2) NOT NULL,
    books_safe DECIMAL(15, 2) NOT NULL,
    drawer_difference DECIMAL(15, 2) NOT NULL,
    safe_difference DECIMAL(15, 2) NOT NULL,
    source JSONB NOT NULL,
    reason TEXT NOT NULL,
    preview_hash TEXT NOT NULL,
    journal_entry_id TEXT,
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cash_reconciliations_tenant ON cash_reconciliations (tenant_id, created_at);
