-- WP-08: POS controls. All additive.
-- Shift requirement per counter (Network / Cloud): NULL = the edition's default (Network: required; Cloud: not
-- required, so existing Cloud shops keep working until the owner switches it on per terminal — owner decision Q3).
ALTER TABLE shop_terminals ADD COLUMN IF NOT EXISTS requires_shift BOOLEAN;

-- Quick PIN switch (owner decision Q2): 4–6 digits, bcrypt; 5 wrong PINs lock PIN sign-in until a password sign-in.
ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_locked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pos_settings ADD COLUMN IF NOT EXISTS quick_pin_enabled BOOLEAN NOT NULL DEFAULT FALSE;

-- Approvals at the counter (price override, discount above the limit): one-use, bound to the exact cart lines.
CREATE TABLE IF NOT EXISTS pos_approvals (
    id TEXT PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    cart_hash TEXT NOT NULL,
    reasons JSONB NOT NULL,
    approver_id TEXT NOT NULL REFERENCES users(id),
    requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    used_by_sale_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pos_approvals_token ON pos_approvals (tenant_id, token_hash);

DO $$
BEGIN
    ALTER TABLE pos_approvals ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON pos_approvals;
    CREATE POLICY tenant_isolation ON pos_approvals FOR ALL
        USING (tenant_id = get_current_tenant_id()) WITH CHECK (tenant_id = get_current_tenant_id());
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Error setting RLS on pos_approvals: %', SQLERRM;
END $$;
