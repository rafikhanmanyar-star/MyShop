-- WP-21 (SQLite dev path): see 105-day-count-corrections.sql.
CREATE TABLE IF NOT EXISTS day_count_corrections (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, shift_id TEXT NOT NULL, previous_counted REAL NOT NULL,
    corrected_counted REAL NOT NULL, difference REAL NOT NULL, reason TEXT NOT NULL, journal_entry_id TEXT,
    recorded_by TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
