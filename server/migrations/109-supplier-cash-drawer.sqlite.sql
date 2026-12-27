-- WP-21-D7 (SQLite dev path): see 109-supplier-cash-drawer.sql (the amount CHECK is not relaxed in this dev path).
ALTER TABLE shift_expenses ADD COLUMN supplier_payment_id TEXT;
ALTER TABLE shift_expenses ADD COLUMN reverses_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN shift_id TEXT;
ALTER TABLE supplier_payments ADD COLUMN cash_source TEXT;
ALTER TABLE supplier_payments ADD COLUMN cash_note TEXT;
