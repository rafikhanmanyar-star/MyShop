-- Owner decision WP-08-Q6 (2026-09-29): sales tax is charged only when the shop has configured its sales-tax
-- registration and item rates; off by default. Settings live on shop_policies next to the existing tax_inclusive
-- ("prices include tax") and default_tax_rate (pre-fills new items).
ALTER TABLE shop_policies ADD COLUMN IF NOT EXISTS sales_tax_registered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shop_policies ADD COLUMN IF NOT EXISTS sales_tax_registration_no TEXT;
ALTER TABLE shop_policies ADD COLUMN IF NOT EXISTS sales_tax_needs_review BOOLEAN NOT NULL DEFAULT FALSE;

-- Upgrade: existing shops must not silently change their customer prices. Before this release the old POS screen and
-- Cloud mobile orders added each item's tax rate ON TOP of its price, with no registration setting (and booked it inside
-- Retail Sales). A shop with any item rate above 0 therefore keeps charging tax the same way: registered, prices
-- excluding tax, and marked "needs review" until the owner confirms the registration details. Every other shop stays
-- unregistered (no tax). The earlier tax_inclusive value (never applied by the old screens) is kept in the audit entry.
WITH taxed AS (
  SELECT DISTINCT p.tenant_id FROM shop_products p WHERE COALESCE(p.tax_rate, 0) > 0
), before AS (
  SELECT t.tenant_id, sp.tax_inclusive AS was_inclusive FROM taxed t LEFT JOIN shop_policies sp ON sp.tenant_id = t.tenant_id
), upserted AS (
  INSERT INTO shop_policies (tenant_id, sales_tax_registered, tax_inclusive, sales_tax_needs_review)
  SELECT tenant_id, TRUE, FALSE, TRUE FROM taxed
  ON CONFLICT (tenant_id) DO UPDATE SET sales_tax_registered = TRUE, tax_inclusive = FALSE, sales_tax_needs_review = TRUE
  RETURNING tenant_id
)
INSERT INTO audit_log (tenant_id, entity, entity_id, action, actor_name, actor_role, reason, before, after, created_at)
SELECT u.tenant_id, 'settings', 'sales_tax', 'sales_tax_kept_on_upgrade', 'MyShop upgrade', 'system',
       'Owner decision WP-08-Q6: this shop had item tax rates and charged tax on top of prices; it keeps doing so until the owner reviews the registration',
       jsonb_build_object('taxInclusiveSetting', b.was_inclusive, 'chargedOnTop', TRUE),
       '{"registered":true,"inclusive":false,"needsReview":true}'::jsonb, NOW()
  FROM upserted u LEFT JOIN before b ON b.tenant_id = u.tenant_id;

-- Returns give back each returned line's own tax (pro rata; the last units exactly what is left of it).
ALTER TABLE shop_sales_return_items ADD COLUMN IF NOT EXISTS tax_amount DECIMAL(15, 2) NOT NULL DEFAULT 0;
ALTER TABLE shop_sales_returns ADD COLUMN IF NOT EXISTS tax_total DECIMAL(15, 2) NOT NULL DEFAULT 0;
