-- WP-10: shop-level settings (approval switches, currency) and per-section Settings edit locks.
-- Additive only. The live schema had no shop_settings table (checked 2026-09-25 on isolated copies).
-- Owner decision 2026-09-25: new settings default OFF; a switch can be enabled only once its enforcement ships.

CREATE TABLE IF NOT EXISTS shop_settings (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    approvals JSONB NOT NULL DEFAULT '{"expenses":false,"corrections":false,"priceOverride":false,"discountsAbovePct":null}'::jsonb,
    currency TEXT NOT NULL DEFAULT 'PKR',
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_by TEXT
);

-- One editor per Settings section (replaces the shop-wide lock for new clients; settings_edit_locks stays for older ones).
CREATE TABLE IF NOT EXISTS settings_section_locks (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    section TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, section)
);
CREATE INDEX IF NOT EXISTS idx_settings_section_locks_expires ON settings_section_locks(expires_at);

DO $$
BEGIN
    EXECUTE 'ALTER TABLE shop_settings ENABLE ROW LEVEL SECURITY';
    EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON shop_settings';
    EXECUTE 'CREATE POLICY tenant_isolation ON shop_settings FOR ALL USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id())';
    EXECUTE 'ALTER TABLE settings_section_locks ENABLE ROW LEVEL SECURITY';
    EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON settings_section_locks';
    EXECUTE 'CREATE POLICY tenant_isolation ON settings_section_locks FOR ALL USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id())';
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on WP-10 tables: %', SQLERRM;
END $$;
