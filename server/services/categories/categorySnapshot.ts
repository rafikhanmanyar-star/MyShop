/**
 * WP-20 — category snapshot written on every posted sale line (owner decision 1), so a later move, rename or
 * merge of the product's category never rewrites historical category reports.
 * Normalises legacy products whose `category_id` points at a sub-category into main + sub.
 */
export interface SaleLineCategorySnapshot {
  categoryId: string | null;
  categoryName: string | null;
  subcategoryId: string | null;
  subcategoryName: string | null;
}

export interface ProductCategoryRow {
  category_id: string | null;
  subcategory_id: string | null;
  c_name: string | null;
  c_parent_id: string | null;
  pc_name: string | null;
  sc_name: string | null;
}

export function snapshotFromRow(row: ProductCategoryRow | undefined): SaleLineCategorySnapshot {
  if (!row || !row.category_id) {
    return {
      categoryId: null,
      categoryName: null,
      subcategoryId: row?.subcategory_id ?? null,
      subcategoryName: row?.subcategory_id ? row.sc_name ?? null : null,
    };
  }
  if (row.c_parent_id) {
    return {
      categoryId: row.c_parent_id,
      categoryName: row.pc_name ?? null,
      subcategoryId: row.subcategory_id ?? row.category_id,
      subcategoryName: row.subcategory_id ? row.sc_name ?? null : row.c_name ?? null,
    };
  }
  return {
    categoryId: row.category_id,
    categoryName: row.c_name ?? null,
    subcategoryId: row.subcategory_id ?? null,
    subcategoryName: row.subcategory_id ? row.sc_name ?? null : null,
  };
}

/** Reads the product's category as it is at posting time (inside the sale transaction). */
export async function fetchSaleLineCategorySnapshot(
  client: { query: (sql: string, params: unknown[]) => Promise<any[]> },
  tenantId: string,
  productId: string
): Promise<SaleLineCategorySnapshot> {
  const rows = await client.query(
    `SELECT p.category_id, p.subcategory_id, c.name AS c_name, c.parent_id AS c_parent_id,
            pc.name AS pc_name, sc.name AS sc_name
     FROM shop_products p
     LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
     LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.tenant_id = p.tenant_id
     LEFT JOIN categories sc ON sc.id = p.subcategory_id AND sc.tenant_id = p.tenant_id
     WHERE p.tenant_id = $1 AND p.id = $2
     LIMIT 1`,
    [tenantId, productId]
  );
  return snapshotFromRow(rows[0]);
}

/**
 * SQL label for category-grouped sales reports. Uses the sale-line snapshot when present (fallback: the
 * product's current main category), and folds categories whose "Show on · Reports" is off into
 * "Other categories". Totals never change: every line is still counted once.
 * Expects aliases: `si` (shop_sale_items), `c` (current main category of the product),
 * `cs` (categories joined on si.category_id_at_sale).
 */
export const REPORT_CATEGORY_LABEL_SQL = `CASE
  WHEN si.category_snapshot_source IS NOT NULL THEN
    CASE
      WHEN si.category_id_at_sale IS NULL THEN 'Uncategorized'
      WHEN cs.show_on_reports = FALSE THEN 'Other categories'
      ELSE COALESCE(si.category_name_at_sale, cs.name, 'Uncategorized')
    END
  WHEN c.id IS NULL THEN 'Uncategorized'
  WHEN c.show_on_reports = FALSE THEN 'Other categories'
  ELSE c.name
END`;

/** Join that the label needs, placed after the join that defines `c`. */
export const REPORT_CATEGORY_SNAPSHOT_JOIN =
  'LEFT JOIN categories cs ON cs.id = si.category_id_at_sale AND cs.tenant_id = si.tenant_id';
