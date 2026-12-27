-- WP-08 (SQLite dev path): see 106-pos-controls.sql.
ALTER TABLE shop_terminals ADD COLUMN requires_shift INTEGER;
ALTER TABLE users ADD COLUMN pin_hash TEXT;
ALTER TABLE users ADD COLUMN pin_failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN pin_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pos_settings ADD COLUMN quick_pin_enabled INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS pos_approvals (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, token_hash TEXT NOT NULL, cart_hash TEXT NOT NULL, reasons TEXT NOT NULL,
    approver_id TEXT NOT NULL, requested_by TEXT, expires_at TEXT NOT NULL, used_at TEXT, used_by_sale_id TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
