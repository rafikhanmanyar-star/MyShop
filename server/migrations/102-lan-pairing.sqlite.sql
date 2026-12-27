-- WP-05 (SQLite dev path): see 102-lan-pairing.sql. Shop Network runs on PostgreSQL.
CREATE TABLE IF NOT EXISTS terminal_pair_requests (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, device_name TEXT NOT NULL, app_version TEXT,
    code TEXT NOT NULL, requester_ip TEXT, status TEXT NOT NULL DEFAULT 'pending', terminal_id TEXT, decided_by TEXT,
    decided_at TEXT, collected_at TEXT, created_at TEXT
);
ALTER TABLE shop_terminals ADD COLUMN device_token_hash TEXT;
ALTER TABLE shop_terminals ADD COLUMN last_seen_at TEXT;
ALTER TABLE shop_terminals ADD COLUMN last_ip TEXT;
ALTER TABLE shop_terminals ADD COLUMN app_version TEXT;
ALTER TABLE shop_terminals ADD COLUMN revoked_at TEXT;
