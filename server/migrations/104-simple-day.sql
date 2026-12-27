-- WP-21: Simple's day (Day Summary). A day is one cashier shift on the shop's single counter (prototype PAGES.day:
-- "one shift per day on the single terminal, so upgrading to Network keeps history"); every drawer rule (sales, refunds,
-- khata cash, corrections, held sales) applies to it unchanged.

ALTER TABLE cashier_shifts
    ADD COLUMN IF NOT EXISTS is_day BOOLEAN NOT NULL DEFAULT FALSE,
    -- The shop-local calendar date the day was opened on.
    ADD COLUMN IF NOT EXISTS business_date DATE,
    -- What the app suggested (the previous day's counted cash, less cash taken out after that close); NULL for the first day.
    ADD COLUMN IF NOT EXISTS opening_suggested DECIMAL(15, 2),
    ADD COLUMN IF NOT EXISTS opening_source_shift_id TEXT REFERENCES cashier_shifts(id) ON DELETE SET NULL,
    -- Required when the confirmed amount differs from the suggestion.
    ADD COLUMN IF NOT EXISTS opening_reason TEXT;

-- One open day per shop, whatever happens (restart, retry after a lost answer, two tabs).
CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_shifts_open_day ON cashier_shifts (tenant_id) WHERE is_day AND status = 'open';
CREATE INDEX IF NOT EXISTS idx_cashier_shifts_day_date ON cashier_shifts (tenant_id, business_date) WHERE is_day;

-- A cashier the owner allows to open and close the day (the owner always may).
ALTER TABLE users ADD COLUMN IF NOT EXISTS day_control BOOLEAN NOT NULL DEFAULT FALSE;

-- Cash taken out of (or put back into) the drawer after its day closed, before the next day opens. The closed day's
-- Z is never changed; the next day's suggested opening cash accounts for these.
CREATE TABLE IF NOT EXISTS day_cash_transfers (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    after_shift_id TEXT NOT NULL REFERENCES cashier_shifts(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
    amount DECIMAL(15, 2) NOT NULL CHECK (amount > 0),
    note TEXT NOT NULL,
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_day_cash_transfers_shift ON day_cash_transfers (tenant_id, after_shift_id);

-- What happened to the steps after "Close day": the Z-slip print and the backup. Each attempt is kept; the day page
-- shows the latest per step, so a failed print or backup is never reported as done.
CREATE TABLE IF NOT EXISTS day_close_steps (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    shift_id TEXT NOT NULL REFERENCES cashier_shifts(id) ON DELETE CASCADE,
    step TEXT NOT NULL CHECK (step IN ('print', 'backup')),
    ok BOOLEAN NOT NULL,
    detail TEXT,
    recorded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_day_close_steps_shift ON day_close_steps (tenant_id, shift_id, step, created_at);

-- Cash expenses in Simple leave a drawer (the open day) or, for the owner with a note, the safe.
ALTER TABLE shift_expenses ADD COLUMN IF NOT EXISTS expense_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_shift_expenses_expense ON shift_expenses (tenant_id, expense_id) WHERE expense_id IS NOT NULL;
ALTER TABLE expenses
    ADD COLUMN IF NOT EXISTS cash_source TEXT,
    ADD COLUMN IF NOT EXISTS cash_note TEXT;

DO $$
BEGIN
    ALTER TABLE day_cash_transfers ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON day_cash_transfers;
    CREATE POLICY tenant_isolation ON day_cash_transfers FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
    ALTER TABLE day_close_steps ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON day_close_steps;
    CREATE POLICY tenant_isolation ON day_close_steps FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on WP-21 tables: %', SQLERRM;
END $$;
