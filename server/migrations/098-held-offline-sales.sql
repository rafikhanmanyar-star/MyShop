-- Offline sales that reach the server after the shift they were rung in has closed (or with no drawer that can take
-- them) are HELD for the owner instead of being refused and retried forever: the original queued sale is kept exactly
-- as sent (payload, sale number, the time it was rung), nothing is booked, and the owner posts it (into an open drawer,
-- the safe, or as the cash counted in the closed shift's overage) or declines it. A closed shift's Z is never changed.
CREATE TABLE IF NOT EXISTS held_sales (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    sale_number TEXT NOT NULL,
    payload JSONB NOT NULL,
    rung_at TIMESTAMPTZ,
    user_id TEXT,
    requested_shift_id TEXT,
    requested_terminal_id TEXT,
    grand_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    cash_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    reason_code TEXT NOT NULL,
    reason_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'posted', 'declined')),
    attempts INTEGER NOT NULL DEFAULT 1,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    resolved_by TEXT,
    resolution JSONB,
    posted_sale_id TEXT,
    UNIQUE (tenant_id, sale_number)
);
CREATE INDEX IF NOT EXISTS idx_held_sales_status ON held_sales (tenant_id, status);

-- A posted held sale keeps when it was rung and which held entry it came from.
ALTER TABLE shop_sales ADD COLUMN IF NOT EXISTS rung_at TIMESTAMPTZ;
ALTER TABLE shop_sales ADD COLUMN IF NOT EXISTS held_sale_id TEXT;

-- A held sale whose cash was counted in a closed shift's overage: that overage is applied to it once, never twice.
CREATE TABLE IF NOT EXISTS shift_overage_settlements (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    shift_id TEXT NOT NULL,
    held_sale_id TEXT NOT NULL,
    amount NUMERIC(15,2) NOT NULL CHECK (amount > 0),
    journal_entry_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, held_sale_id)
);

-- 'closed_shift': the sale's cash is the cash counted in a closed shift's overage (see shift_overage_settlements).
ALTER TABLE shop_sales DROP CONSTRAINT IF EXISTS ck_shop_sales_cash_source;
ALTER TABLE shop_sales ADD CONSTRAINT ck_shop_sales_cash_source CHECK (cash_source IS NULL OR cash_source IN ('drawer', 'safe', 'closed_shift'));
