-- Full Shop Backup/Restore (FB-5). Two things, nothing else, and no existing row is changed:
--
--   restore_records            one row per COMMITTED restore of a Full Shop Backup into this database. It is written inside the same
--                              transaction that inserts the restored shop, so it cannot exist without the data and cannot be missing when
--                              the data exists: it IS the commit marker the start-up recovery looks at, the duplicate-restore guard
--                              (UNIQUE on the backup's content hash) and the audit record (what was restored, from what, with which
--                              decisions and which reconciliation result).
--
--   restored_historical        a marker on rows that a restore brought in as HISTORY of the source business and must never act as part of
--                              today's Standalone operation: users (historical identities; they cannot sign in), counter shifts (an
--                              old open Cloud shift must not block opening today's shift or closing the day), terminals (historic Cloud
--                              counters are never the active terminal). Reports keep reading them; operational queries skip them.
CREATE TABLE IF NOT EXISTS restore_records (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    restore_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    format_version INTEGER NOT NULL,
    source_shop_id TEXT,
    source_shop_name TEXT,
    source_edition TEXT,
    source_lineage TEXT,
    source_schema_level INTEGER,
    adapter TEXT,
    backup_created_at TIMESTAMPTZ,
    restored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    restored_by TEXT,
    pre_restore_backup TEXT,
    state TEXT NOT NULL DEFAULT 'committed' CHECK (state = 'committed'),
    decisions JSONB,
    report JSONB,
    PRIMARY KEY (tenant_id, restore_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_restore_records_content ON restore_records (tenant_id, content_hash);

ALTER TABLE users ADD COLUMN IF NOT EXISTS restored_historical BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE cashier_shifts ADD COLUMN IF NOT EXISTS restored_historical BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS restored_historical BOOLEAN NOT NULL DEFAULT FALSE;
