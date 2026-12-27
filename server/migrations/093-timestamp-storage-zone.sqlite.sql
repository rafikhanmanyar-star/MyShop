-- WP-17b (SQLite dev path): SQLite writes CURRENT_TIMESTAMP in UTC, so its storage zone is UTC.
CREATE TABLE IF NOT EXISTS db_conventions (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO db_conventions (name, value) VALUES ('timestamp_storage_timezone', 'UTC');
