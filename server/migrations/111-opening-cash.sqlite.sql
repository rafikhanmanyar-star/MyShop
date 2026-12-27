-- Opening cash (SQLite dev path): see 111-opening-cash.sql. Tables only; nothing is posted.
CREATE TABLE IF NOT EXISTS cash_opening_balances (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL UNIQUE, drawer_amount REAL NOT NULL, safe_amount REAL NOT NULL, note TEXT,
    journal_entry_id TEXT, recorded_by TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS cash_reconciliations (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, counted_drawer REAL NOT NULL, counted_safe REAL NOT NULL, books_drawer REAL NOT NULL,
    books_safe REAL NOT NULL, drawer_difference REAL NOT NULL, safe_difference REAL NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL,
    preview_hash TEXT NOT NULL, journal_entry_id TEXT, recorded_by TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
