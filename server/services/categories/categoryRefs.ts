/**
 * WP-20 — resolve a category reference sent with a product (id, or a name from an import / older client).
 * Id first (the old code treated any value shorter than 32 characters as a name, so short ids were looked up
 * by name and lost); then an exact, case-insensitive name among active product categories (mains first).
 * A merged category resolves to the category it was merged into.
 */
import { UNCATEGORISED_ID } from './categoryRules.js';

type Queryable = { query: (sql: string, params: unknown[]) => Promise<any[]> };

export async function resolveCategoryRef(client: Queryable, tenantId: string, ref: unknown): Promise<string | null> {
  const v = String(ref ?? '').trim();
  if (!v || v === 'General' || v === UNCATEGORISED_ID) return null;
  const byId = await client.query(
    `SELECT id, archived_at, merged_into_id FROM categories
     WHERE tenant_id = $1 AND id = $2 AND type = 'product' AND deleted_at IS NULL LIMIT 1`,
    [tenantId, v]
  );
  if (byId.length) {
    const row = byId[0];
    if (!row.archived_at) return row.id;
    return row.merged_into_id ?? null;
  }
  const byName = await client.query(
    `SELECT id FROM categories
     WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL AND archived_at IS NULL AND LOWER(name) = LOWER($2)
     ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, created_at
     LIMIT 1`,
    [tenantId, v]
  );
  return byName[0]?.id ?? null;
}
