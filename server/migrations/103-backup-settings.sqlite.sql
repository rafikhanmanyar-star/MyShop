-- WP-12 (SQLite dev path): see 103-backup-settings.sql.
CREATE TABLE IF NOT EXISTS backup_settings (
    id INTEGER PRIMARY KEY DEFAULT 1, daily_time TEXT NOT NULL DEFAULT '23:30', second_folder TEXT,
    keep_second INTEGER NOT NULL DEFAULT 14, updated_at TEXT, updated_by TEXT
);
INSERT OR IGNORE INTO backup_settings (id) VALUES (1);
