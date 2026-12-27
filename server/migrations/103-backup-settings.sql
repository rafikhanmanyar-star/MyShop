-- WP-12: backup schedule and second copy (Simple / Network Main PC; one shop per database, so one row).
CREATE TABLE IF NOT EXISTS backup_settings (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    daily_time TEXT NOT NULL DEFAULT '23:30',
    second_folder TEXT,
    keep_second INTEGER NOT NULL DEFAULT 14,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by TEXT
);
INSERT INTO backup_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
