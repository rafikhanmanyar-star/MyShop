-- Held offline sales (SQLite dev path): tables and columns without constraints. The feature runs on PostgreSQL.
CREATE TABLE IF NOT EXISTS held_sales (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sale_number TEXT NOT NULL, payload TEXT NOT NULL, rung_at TEXT, user_id TEXT,
    requested_shift_id TEXT, requested_terminal_id TEXT, grand_total REAL DEFAULT 0, cash_amount REAL DEFAULT 0, reason_code TEXT NOT NULL,
    reason_text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'held', attempts INTEGER NOT NULL DEFAULT 1, first_seen_at TEXT, last_seen_at TEXT,
    resolved_at TEXT, resolved_by TEXT, resolution TEXT, posted_sale_id TEXT, UNIQUE (tenant_id, sale_number)
);
ALTER TABLE shop_sales ADD COLUMN rung_at TEXT;
ALTER TABLE shop_sales ADD COLUMN held_sale_id TEXT;
CREATE TABLE IF NOT EXISTS shift_overage_settlements (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, shift_id TEXT NOT NULL, held_sale_id TEXT NOT NULL, amount REAL NOT NULL,
    journal_entry_id TEXT, created_at TEXT, UNIQUE (tenant_id, held_sale_id)
);
