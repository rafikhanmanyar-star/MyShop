-- Owner decision WP-21-D7 (2026-09-29): supplier payments in cash (and bills paid in cash when posted) go through the
-- drawer — the open day (Simple) / the payer's open shift — or the owner's safe with a note, like cash expenses (D6).
-- A drawer's cash paid out is a shift_expenses row; a correction that puts that cash back is a negative row, so the
-- drawer's expected cash follows both. Entries made before this release are unchanged.
ALTER TABLE shift_expenses ADD COLUMN IF NOT EXISTS supplier_payment_id TEXT;
ALTER TABLE shift_expenses ADD COLUMN IF NOT EXISTS reverses_id TEXT;
ALTER TABLE shift_expenses DROP CONSTRAINT IF EXISTS shift_expenses_amount_check;
ALTER TABLE shift_expenses ADD CONSTRAINT shift_expenses_amount_check CHECK (amount <> 0);
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS shift_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS cash_source TEXT;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS cash_note TEXT;
