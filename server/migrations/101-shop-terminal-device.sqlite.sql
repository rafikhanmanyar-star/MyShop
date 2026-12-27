-- WP-04 (SQLite dev path): per-machine terminal identity.
ALTER TABLE shop_terminals ADD COLUMN device_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_terminals_device_id ON shop_terminals (device_id) WHERE device_id IS NOT NULL;
