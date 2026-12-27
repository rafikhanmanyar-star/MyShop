-- Durable idempotency for money-creating saves (Option A follow-up, 2026-09-28). A till that did not get the answer
-- to a save ("Not confirmed") repeats it with the same Idempotency-Key. The key row is written INSIDE the transaction
-- that records the expense / bill / payment / return / journal, so it exists exactly when the record exists; a repeat
-- gets the original answer back and can never record a second one.
CREATE TABLE IF NOT EXISTS idempotency_keys (
    tenant_id TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    user_id TEXT,
    status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('committed', 'completed')),
    response_status INTEGER,
    response_body JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created ON idempotency_keys (created_at);
