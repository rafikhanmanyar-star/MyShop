-- WP-08-Q6 (SQLite dev path): see 110-sales-tax.sql (same upgrade rule, without the audit entry).
ALTER TABLE shop_policies ADD COLUMN sales_tax_registered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_policies ADD COLUMN sales_tax_registration_no TEXT;
ALTER TABLE shop_policies ADD COLUMN sales_tax_needs_review INTEGER NOT NULL DEFAULT 0;
INSERT INTO shop_policies (tenant_id, sales_tax_registered, tax_inclusive, sales_tax_needs_review)
  SELECT DISTINCT tenant_id, 1, 0, 1 FROM shop_products WHERE COALESCE(tax_rate, 0) > 0
  ON CONFLICT (tenant_id) DO UPDATE SET sales_tax_registered = 1, tax_inclusive = 0, sales_tax_needs_review = 1;
ALTER TABLE shop_sales_return_items ADD COLUMN tax_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE shop_sales_returns ADD COLUMN tax_total REAL NOT NULL DEFAULT 0;
