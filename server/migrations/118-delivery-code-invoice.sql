-- UAT25 D-05 / MD-10 (Cloud fulfilment). Same columns in every edition for schema parity; only Cloud uses them.
-- delivery_code: the customer's 8-digit code for this delivery task; the rider must enter it. Never returned to riders.
-- delivery_code_attempts: wrong entries; the task locks after 5 and staff must reassign (a new code is issued).
-- invoice_number / invoiced_at: the one invoice reference of a delivered Cloud order, set in the delivery posting
-- transaction (INV-<order number>); historical delivered orders are NOT backfilled (separate owner-approved repair).
ALTER TABLE delivery_orders ADD COLUMN IF NOT EXISTS delivery_code text;
ALTER TABLE delivery_orders ADD COLUMN IF NOT EXISTS delivery_code_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE mobile_orders ADD COLUMN IF NOT EXISTS invoice_number text;
ALTER TABLE mobile_orders ADD COLUMN IF NOT EXISTS invoiced_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS mobile_orders_invoice_number_uq ON mobile_orders (tenant_id, invoice_number) WHERE invoice_number IS NOT NULL;
