-- UAT F11/F12/F13 (SQLite dev path): same columns, without constraints.
ALTER TABLE khata_ledger ADD COLUMN shift_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN terminal_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN cash_source TEXT;
ALTER TABLE khata_ledger ADD COLUMN cash_source_note TEXT;
ALTER TABLE shop_sales ADD COLUMN cash_source TEXT;
ALTER TABLE shop_sales ADD COLUMN cash_source_note TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN cash_source TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN cash_source_note TEXT;
ALTER TABLE correction_requests ADD COLUMN cash_source TEXT;
