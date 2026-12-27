-- WP-21 (SQLite dev path): see 104-simple-day.sql. The day runs on PostgreSQL.
ALTER TABLE cashier_shifts ADD COLUMN is_day INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cashier_shifts ADD COLUMN business_date TEXT;
ALTER TABLE cashier_shifts ADD COLUMN opening_suggested REAL;
ALTER TABLE cashier_shifts ADD COLUMN opening_source_shift_id TEXT;
ALTER TABLE cashier_shifts ADD COLUMN opening_reason TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_shifts_open_day ON cashier_shifts (tenant_id) WHERE is_day = 1 AND status = 'open';
ALTER TABLE users ADD COLUMN day_control INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS day_cash_transfers (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, after_shift_id TEXT NOT NULL, direction TEXT NOT NULL, amount REAL NOT NULL,
    note TEXT NOT NULL, recorded_by TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS day_close_steps (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, shift_id TEXT NOT NULL, step TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT,
    recorded_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE shift_expenses ADD COLUMN expense_id TEXT;
ALTER TABLE expenses ADD COLUMN cash_source TEXT;
ALTER TABLE expenses ADD COLUMN cash_note TEXT;
