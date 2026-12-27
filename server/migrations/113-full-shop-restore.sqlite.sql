-- Full Shop Restore (SQLite dev path): see 113-full-shop-restore.sql. The restore itself is PostgreSQL only; the columns keep both paths in step.
CREATE TABLE IF NOT EXISTS restore_records (
    tenant_id TEXT NOT NULL, restore_id TEXT NOT NULL, content_hash TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, format_version INTEGER NOT NULL,
    source_shop_id TEXT, source_shop_name TEXT, source_edition TEXT, source_lineage TEXT, source_schema_level INTEGER, adapter TEXT, backup_created_at TEXT,
    restored_at TEXT DEFAULT CURRENT_TIMESTAMP, restored_by TEXT, pre_restore_backup TEXT, state TEXT NOT NULL DEFAULT 'committed', decisions TEXT, report TEXT,
    PRIMARY KEY (tenant_id, restore_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_restore_records_content ON restore_records (tenant_id, content_hash);
ALTER TABLE users ADD COLUMN restored_historical INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cashier_shifts ADD COLUMN restored_historical INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_terminals ADD COLUMN restored_historical INTEGER NOT NULL DEFAULT 0;
