-- WP-20: product categories — archive / merge history / ordering / "show on" flags,
-- and a category snapshot on every sale line so later moves or merges do not rewrite history.
-- Additive only. The backfill fills the NEW snapshot columns and touches no amount column.

ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS merged_into_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS show_on_pos BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS show_on_reports BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS show_on_mobile BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS idx_categories_tenant_archived ON categories(tenant_id, archived_at);

ALTER TABLE shop_sale_items ADD COLUMN IF NOT EXISTS category_id_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN IF NOT EXISTS category_name_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN IF NOT EXISTS subcategory_id_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN IF NOT EXISTS subcategory_name_at_sale TEXT;
-- 'sale' = recorded when the sale was posted; 'backfill' = approximated by this migration
ALTER TABLE shop_sale_items ADD COLUMN IF NOT EXISTS category_snapshot_source TEXT;
CREATE INDEX IF NOT EXISTS idx_shop_sale_items_tenant_cat_snapshot ON shop_sale_items(tenant_id, category_id_at_sale);

-- Backfill (approximation): existing lines take their product's category as it is now.
-- A product whose category_id points at a sub-category is normalised to main + sub.
UPDATE shop_sale_items si SET
  category_id_at_sale = CASE WHEN c.parent_id IS NOT NULL THEN c.parent_id ELSE p.category_id END,
  category_name_at_sale = CASE WHEN c.parent_id IS NOT NULL THEN pc.name ELSE c.name END,
  subcategory_id_at_sale = COALESCE(p.subcategory_id, CASE WHEN c.parent_id IS NOT NULL THEN p.category_id END),
  subcategory_name_at_sale = COALESCE(sc.name, CASE WHEN c.parent_id IS NOT NULL THEN c.name END),
  category_snapshot_source = 'backfill'
FROM shop_products p
LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.tenant_id = c.tenant_id
LEFT JOIN categories sc ON sc.id = p.subcategory_id AND sc.tenant_id = p.tenant_id
WHERE p.id = si.product_id AND p.tenant_id = si.tenant_id AND si.category_snapshot_source IS NULL;
