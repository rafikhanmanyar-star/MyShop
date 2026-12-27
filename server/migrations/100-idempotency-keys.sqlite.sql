-- Idempotency keys (SQLite dev path): see 100-idempotency-keys.sql. The feature runs on PostgreSQL.
CREATE TABLE IF NOT EXISTS idempotency_keys (
    tenant_id TEXT NOT NULL, idem_key TEXT NOT NULL, scope TEXT NOT NULL, request_hash TEXT NOT NULL, user_id TEXT,
    status TEXT NOT NULL DEFAULT 'committed', response_status INTEGER, response_body TEXT, created_at TEXT, completed_at TEXT,
    PRIMARY KEY (tenant_id, idem_key)
);
