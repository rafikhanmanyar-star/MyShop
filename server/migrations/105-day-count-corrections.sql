-- WP-21 correction workflow: a closed day is never reopened (its Z-slip stays as printed). A drawer count found to be
-- wrong after closing is corrected here: the corrected amount, the reason, who and when, and the adjusting journal.
-- The day's stored Z snapshot and closing columns are not touched; the next opening suggestion uses the latest
-- correction.
CREATE TABLE IF NOT EXISTS day_count_corrections (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    shift_id TEXT NOT NULL REFERENCES cashier_shifts(id) ON DELETE CASCADE,
    previous_counted DECIMAL(15, 2) NOT NULL,
    corrected_counted DECIMAL(15, 2) NOT NULL CHECK (corrected_counted >= 0),
    difference DECIMAL(15, 2) NOT NULL,
    reason TEXT NOT NULL,
    journal_entry_id TEXT,
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_day_count_corrections_shift ON day_count_corrections (tenant_id, shift_id, created_at);

DO $$
BEGIN
    ALTER TABLE day_count_corrections ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON day_count_corrections;
    CREATE POLICY tenant_isolation ON day_count_corrections FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on day_count_corrections: %', SQLERRM;
END $$;
