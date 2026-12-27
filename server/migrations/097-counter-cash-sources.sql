-- UAT F11/F12/F13: where counter cash went. A cash khata receipt records its drawer (shift, terminal) or the safe, and
-- who took it; a sale or return correction that moves cash records the safe when it did not go through a drawer.
-- 'drawer' rows carry shift_id; 'safe' rows carry a note; NULL = not counter cash (bank, khata) or recorded before this.
ALTER TABLE khata_ledger ADD COLUMN IF NOT EXISTS shift_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN IF NOT EXISTS terminal_id TEXT;
ALTER TABLE khata_ledger ADD COLUMN IF NOT EXISTS cash_source TEXT;
ALTER TABLE khata_ledger ADD COLUMN IF NOT EXISTS cash_source_note TEXT;
ALTER TABLE shop_sales ADD COLUMN IF NOT EXISTS cash_source TEXT;
ALTER TABLE shop_sales ADD COLUMN IF NOT EXISTS cash_source_note TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN IF NOT EXISTS cash_source TEXT;
ALTER TABLE shop_sales_returns ADD COLUMN IF NOT EXISTS cash_source_note TEXT;
DO $$ BEGIN
  ALTER TABLE khata_ledger ADD CONSTRAINT ck_khata_ledger_cash_source CHECK (cash_source IS NULL OR cash_source IN ('drawer', 'safe'));
  ALTER TABLE shop_sales ADD CONSTRAINT ck_shop_sales_cash_source CHECK (cash_source IS NULL OR cash_source IN ('drawer', 'safe'));
  ALTER TABLE shop_sales_returns ADD CONSTRAINT ck_shop_sales_returns_cash_source CHECK (cash_source IS NULL OR cash_source IN ('drawer', 'safe'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_khata_ledger_shift ON khata_ledger (tenant_id, shift_id) WHERE shift_id IS NOT NULL;
-- A correction request keeps the cash source it was asked with (drawer or safe), so an approval posts it the same way.
ALTER TABLE correction_requests ADD COLUMN IF NOT EXISTS cash_source JSONB;
