-- WP-10 (SQLite dev path): same tables as the Postgres file, without RLS.
CREATE TABLE IF NOT EXISTS shop_settings (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    approvals TEXT NOT NULL DEFAULT '{"expenses":false,"corrections":false,"priceOverride":false,"discountsAbovePct":null}',
    currency TEXT NOT NULL DEFAULT 'PKR',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT
);

CREATE TABLE IF NOT EXISTS settings_section_locks (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    section TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT,
    acquired_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    PRIMARY KEY (tenant_id, section)
);
CREATE INDEX IF NOT EXISTS idx_settings_section_locks_expires ON settings_section_locks(expires_at);
