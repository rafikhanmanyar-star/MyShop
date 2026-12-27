-- WP-21-D5 (SQLite dev path): see 108-safe-moves.sql (no CHECK constraints on this table in SQLite).
ALTER TABLE day_cash_transfers ADD COLUMN kind TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN source TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN bank_account_id TEXT;
ALTER TABLE day_cash_transfers ADD COLUMN journal_entry_id TEXT;
