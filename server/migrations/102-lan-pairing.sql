-- WP-05: Shop Network counters. A counter asks to join (pair request, shown with a 6-character code), the owner
-- approves it in Settings › Terminals, and the counter collects a device token ONCE; only its SHA-256 is kept.
-- A terminal is the machine (device_id), not the sign-in session. Revoking a terminal stops its next checkout.
CREATE TABLE IF NOT EXISTS terminal_pair_requests (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    app_version TEXT,
    code TEXT NOT NULL,
    requester_ip TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'collected', 'expired')),
    terminal_id TEXT,
    decided_by TEXT,
    decided_at TIMESTAMPTZ,
    collected_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_terminal_pair_requests_status ON terminal_pair_requests (tenant_id, status, created_at);
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS device_token_hash TEXT;
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS last_ip TEXT;
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS app_version TEXT;
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
