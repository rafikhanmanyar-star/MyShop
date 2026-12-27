-- Accountant attestation belongs to the shop/account pair. No backfill from codes.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS posting_role text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS posting_review text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS control_protected boolean NOT NULL DEFAULT false;
ALTER TABLE expense_categories ADD COLUMN IF NOT EXISTS entry_hidden boolean NOT NULL DEFAULT false;
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS calendar_anchor date;
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS end_day date;
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS occurrence_override jsonb;
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS occurrence_history jsonb NOT NULL DEFAULT '[]';
ALTER TABLE recurring_expenses ALTER COLUMN auto_generate SET DEFAULT false;
CREATE TABLE IF NOT EXISTS expense_receipt_review (
  tenant_id text NOT NULL REFERENCES tenants(id),
  receipt_key text NOT NULL,
  first_actor text NOT NULL,
  last_activity timestamptz,
  PRIMARY KEY(tenant_id,receipt_key)
);
ALTER TABLE expense_receipt_review ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON expense_receipt_review;
CREATE POLICY tenant_isolation ON expense_receipt_review FOR ALL
  USING (tenant_id=get_current_tenant_id()) WITH CHECK (tenant_id=get_current_tenant_id());
