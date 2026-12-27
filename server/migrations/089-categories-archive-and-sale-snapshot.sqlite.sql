-- WP-20 (SQLite dev path): same columns as the Postgres file; SQLite has no ADD COLUMN IF NOT EXISTS,
-- the runner skips statements that fail because a column already exists.

ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE categories ADD COLUMN archived_at DATETIME;
ALTER TABLE categories ADD COLUMN merged_into_id TEXT;
ALTER TABLE categories ADD COLUMN show_on_pos INTEGER NOT NULL DEFAULT 1;
ALTER TABLE categories ADD COLUMN show_on_reports INTEGER NOT NULL DEFAULT 1;
ALTER TABLE categories ADD COLUMN show_on_mobile INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_categories_tenant_archived ON categories(tenant_id, archived_at);

ALTER TABLE shop_sale_items ADD COLUMN category_id_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN category_name_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN subcategory_id_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN subcategory_name_at_sale TEXT;
ALTER TABLE shop_sale_items ADD COLUMN category_snapshot_source TEXT;
CREATE INDEX IF NOT EXISTS idx_shop_sale_items_tenant_cat_snapshot ON shop_sale_items(tenant_id, category_id_at_sale);

UPDATE shop_sale_items SET
  category_id_at_sale = (SELECT CASE WHEN c.parent_id IS NOT NULL THEN c.parent_id ELSE p.category_id END
    FROM shop_products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = shop_sale_items.product_id),
  category_name_at_sale = (SELECT CASE WHEN c.parent_id IS NOT NULL THEN pc.name ELSE c.name END
    FROM shop_products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories pc ON pc.id = c.parent_id
    WHERE p.id = shop_sale_items.product_id),
  subcategory_id_at_sale = (SELECT COALESCE(p.subcategory_id, CASE WHEN c.parent_id IS NOT NULL THEN p.category_id END)
    FROM shop_products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = shop_sale_items.product_id),
  subcategory_name_at_sale = (SELECT COALESCE(sc.name, CASE WHEN c.parent_id IS NOT NULL THEN c.name END)
    FROM shop_products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories sc ON sc.id = p.subcategory_id
    WHERE p.id = shop_sale_items.product_id),
  category_snapshot_source = 'backfill'
WHERE category_snapshot_source IS NULL;
