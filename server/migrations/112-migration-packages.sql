-- MyShop-to-MyShop migration package (1.2.9-uat). The package registry that makes a double opening-stock posting impossible,
-- the SKU/batch/image mapping used by the reconciliation, and an attempt log. Tables only: this migration posts nothing and
-- changes no existing row. Posting is an owner action in Settings > Data import / export (Standalone only).
--   migration_packages          one row per POSTED package. PRIMARY KEY (tenant_id, package_id): the same package id can never be
--                               posted twice, even by two requests at the same moment. content_hash is indexed so the same content
--                               under a new package id (a re-export) is recognised and shown as a warning.
--   migration_package_items     what the posting created, SKU by SKU: product, batches, movements, copied images. The reconciliation
--                               reads only these rows, so it compares exactly what the migration wrote.
--   migration_package_attempts  every posting attempt (refused or failed attempts leave no business data; this log says why).
CREATE TABLE IF NOT EXISTS migration_packages (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    package_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    format_version INTEGER NOT NULL,
    source_shop TEXT,
    source_edition TEXT,
    exported_at TIMESTAMPTZ,
    posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    posted_by TEXT,
    backup_filename TEXT,
    decisions JSONB,
    counts JSONB,
    totals JSONB,
    result TEXT CHECK (result IN ('PASS', 'FAIL')),
    report JSONB,
    PRIMARY KEY (tenant_id, package_id)
);
CREATE INDEX IF NOT EXISTS idx_migration_packages_hash ON migration_packages (tenant_id, content_hash);

CREATE TABLE IF NOT EXISTS migration_package_items (
    tenant_id TEXT NOT NULL,
    package_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('sku', 'batch', 'movement', 'image', 'warehouse', 'journal')),
    source_key TEXT NOT NULL,
    dest_id TEXT,
    sku TEXT,
    detail JSONB,
    PRIMARY KEY (tenant_id, package_id, kind, source_key),
    FOREIGN KEY (tenant_id, package_id) REFERENCES migration_packages (tenant_id, package_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_migration_package_items_dest ON migration_package_items (tenant_id, kind, dest_id);

CREATE TABLE IF NOT EXISTS migration_package_attempts (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL,
    package_id TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor TEXT,
    outcome TEXT NOT NULL,
    message TEXT,
    backup_filename TEXT
);
CREATE INDEX IF NOT EXISTS idx_migration_package_attempts_pkg ON migration_package_attempts (tenant_id, package_id, at);
