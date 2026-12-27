-- Migration package registry (SQLite dev path): see 112-migration-packages.sql. Tables only; nothing is posted.
CREATE TABLE IF NOT EXISTS migration_packages (
    tenant_id TEXT NOT NULL, package_id TEXT NOT NULL, content_hash TEXT NOT NULL, format_version INTEGER NOT NULL, source_shop TEXT,
    source_edition TEXT, exported_at TEXT, posted_at TEXT DEFAULT CURRENT_TIMESTAMP, posted_by TEXT, backup_filename TEXT, decisions TEXT,
    counts TEXT, totals TEXT, result TEXT, report TEXT, PRIMARY KEY (tenant_id, package_id)
);
CREATE INDEX IF NOT EXISTS idx_migration_packages_hash ON migration_packages (tenant_id, content_hash);
CREATE TABLE IF NOT EXISTS migration_package_items (
    tenant_id TEXT NOT NULL, package_id TEXT NOT NULL, kind TEXT NOT NULL, source_key TEXT NOT NULL, dest_id TEXT, sku TEXT, detail TEXT,
    PRIMARY KEY (tenant_id, package_id, kind, source_key)
);
CREATE INDEX IF NOT EXISTS idx_migration_package_items_dest ON migration_package_items (tenant_id, kind, dest_id);
CREATE TABLE IF NOT EXISTS migration_package_attempts (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, package_id TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP, actor TEXT, outcome TEXT NOT NULL,
    message TEXT, backup_filename TEXT
);
CREATE INDEX IF NOT EXISTS idx_migration_package_attempts_pkg ON migration_package_attempts (tenant_id, package_id, at);
