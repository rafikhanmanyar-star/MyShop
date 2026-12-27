-- Owner decision WP-21-D5 (2026-09-29): cash moved after a day closed posts to the books. Each move records its kind
-- (drawer → safe, safe → drawer, bank deposit), where the cash came from, the bank account for a deposit and its
-- journal. `direction` keeps meaning "for the drawer": out / in, or none (a deposit straight from the safe).
-- Moves recorded before this release keep their rows unchanged (no journal; historic cash stays UNKNOWN).
ALTER TABLE day_cash_transfers ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN IF NOT EXISTS bank_account_id TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN IF NOT EXISTS journal_entry_id TEXT;
ALTER TABLE day_cash_transfers DROP CONSTRAINT IF EXISTS day_cash_transfers_direction_check;
ALTER TABLE day_cash_transfers ADD CONSTRAINT day_cash_transfers_direction_check CHECK (direction IN ('out', 'in', 'none'));
ALTER TABLE day_cash_transfers DROP CONSTRAINT IF EXISTS day_cash_transfers_kind_check;
ALTER TABLE day_cash_transfers ADD CONSTRAINT day_cash_transfers_kind_check CHECK (kind IS NULL OR kind IN ('to_safe', 'from_safe', 'deposit'));
