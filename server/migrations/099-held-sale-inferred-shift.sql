-- UAT F17: a queued offline sale that names no shift (the till lost it while offline) is matched, as evidence only, to the
-- shift that was open for that cashier on that counter when it was rung. shift_inferred marks that the shift was not
-- sent by the till. The owner still decides where its cash is.
ALTER TABLE held_sales ADD COLUMN IF NOT EXISTS shift_inferred BOOLEAN NOT NULL DEFAULT FALSE;
