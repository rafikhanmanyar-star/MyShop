-- UAT F17 (SQLite dev path): see 099-held-sale-inferred-shift.sql.
ALTER TABLE held_sales ADD COLUMN shift_inferred INTEGER NOT NULL DEFAULT 0;
