-- WP-04: the PC that set the shop up is its first terminal (AD-7: per-machine terminal identity; pairing is WP-05).
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS device_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_terminals_device_id ON shop_terminals (device_id) WHERE device_id IS NOT NULL;
