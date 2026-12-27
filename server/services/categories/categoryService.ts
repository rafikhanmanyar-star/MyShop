/**
 * WP-20 — product categories (main + sub): list with counts, create/rename/move, merge, archive/restore,
 * bulk assign, per-category stats. Rules live in `categoryRules.ts`; every write runs in one transaction,
 * filters by tenant and bumps `updated_at` (offline caches and delta sync rely on it).
 */
import { randomUUID } from 'node:crypto';
import { getDatabaseService } from '../databaseService.js';
import {
  UNCATEGORISED_ID,
  CategoryRuleError,
  assignmentFor,
  planArchive,
  planCreate,
  planMerge,
  planUpdate,
  assertCanRestore,
  type CategoryRow,
} from './categoryRules.js';

export interface ShowOn {
  pos: boolean;
  reports: boolean;
  mobile: boolean;
}

export interface CategoryListRow {
  id: string;
  name: string;
  type: string;
  parent_id: string | null;
  mobile_icon_url: string | null;
  created_at: string;
  sort_order: number;
  archived_at: string | null;
  merged_into_id: string | null;
  show_on_pos: boolean;
  show_on_reports: boolean;
  show_on_mobile: boolean;
  item_count?: number;
}

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 't' || v === 'true';

function mapRow(r: any): CategoryListRow {
  return {
    id: r.id,
    name: r.name,
    type: r.type ?? 'product',
    parent_id: r.parent_id ?? null,
    mobile_icon_url: r.mobile_icon_url ?? null,
    created_at: r.created_at,
    sort_order: Number(r.sort_order ?? 0),
    archived_at: r.archived_at ?? null,
    merged_into_id: r.merged_into_id ?? null,
    show_on_pos: r.show_on_pos === undefined || r.show_on_pos === null ? true : truthy(r.show_on_pos),
    show_on_reports: r.show_on_reports === undefined || r.show_on_reports === null ? true : truthy(r.show_on_reports),
    show_on_mobile: r.show_on_mobile === undefined || r.show_on_mobile === null ? true : truthy(r.show_on_mobile),
    ...(r.item_count !== undefined ? { item_count: Number(r.item_count) || 0 } : {}),
  };
}

/** Products "in" a category: main via category_id, sub via subcategory_id. */
const PRODUCT_IN_CATEGORY = '(p.category_id = $2 OR p.subcategory_id = $2)';
const ACTIVE_PRODUCT = 'COALESCE(p.is_active, TRUE) = TRUE';

export class CategoryService {
  private db = getDatabaseService();

  private async loadRows(client: any, tenantId: string, withArchived = true): Promise<CategoryRow[]> {
    return client.query(
      `SELECT id, name, parent_id, archived_at, merged_into_id FROM categories
       WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL${withArchived ? '' : ' AND archived_at IS NULL'}`,
      [tenantId]
    );
  }

  async list(tenantId: string, opts: { includeArchived?: boolean; withCounts?: boolean } = {}): Promise<CategoryListRow[]> {
    const counts = opts.withCounts
      ? `, (SELECT COUNT(*) FROM shop_products p WHERE p.tenant_id = c.tenant_id
            AND (p.category_id = c.id OR p.subcategory_id = c.id) AND ${ACTIVE_PRODUCT}) AS item_count`
      : '';
    const rows = await this.db.query(
      `SELECT c.id, c.name, c.type, c.parent_id, c.mobile_icon_url, c.created_at, c.sort_order, c.archived_at,
              c.merged_into_id, c.show_on_pos, c.show_on_reports, c.show_on_mobile${counts}
       FROM categories c
       WHERE c.tenant_id = $1 AND c.type = 'product' AND c.deleted_at IS NULL
         ${opts.includeArchived ? '' : 'AND c.archived_at IS NULL'}
       ORDER BY c.sort_order, c.created_at, c.name`,
      [tenantId]
    );
    return rows.map(mapRow);
  }

  /** Categories tab header: list with counts, plus the virtual "Uncategorised" row and the total item count. */
  async overview(tenantId: string, includeArchived: boolean) {
    const [categories, totals] = await Promise.all([
      this.list(tenantId, { includeArchived, withCounts: true }),
      this.db.query(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN p.category_id IS NULL THEN 1 ELSE 0 END) AS uncategorised
         FROM shop_products p WHERE p.tenant_id = $1 AND ${ACTIVE_PRODUCT}`,
        [tenantId]
      ),
    ]);
    return {
      categories,
      totalItems: Number(totals[0]?.total) || 0,
      uncategorisedCount: Number(totals[0]?.uncategorised) || 0,
    };
  }

  async create(
    tenantId: string,
    input: { name: unknown; parentId?: string | null; mobileIconUrl?: string | null; showOn?: Partial<ShowOn> },
    /** uat.32: inside the caller's transaction (the Excel item import is all-or-nothing). */
    tx?: any
  ): Promise<string> {
    const run = <T,>(cb: (client: any) => Promise<T>) => (tx ? cb(tx) : this.db.transaction(cb));
    return run(async (client) => {
      const plan = planCreate(await this.loadRows(client, tenantId), input);
      const id = `shop_cat_${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 9)}`;
      const showOn = { pos: true, reports: true, mobile: true, ...(input.showOn ?? {}) };
      await client.query(
        `INSERT INTO categories (id, tenant_id, name, type, parent_id, mobile_icon_url,
            show_on_pos, show_on_reports, show_on_mobile, created_at, updated_at)
         VALUES ($1, $2, $3, 'product', $4, $5, $6, $7, $8, NOW(), NOW())`,
        [id, tenantId, plan.name, plan.parentId, input.mobileIconUrl ?? null, !!showOn.pos, !!showOn.reports, !!showOn.mobile]
      );
      return id;
    });
  }

  /** Rename, change icon / show-on, or move (parent change). Products follow a moved sub. */
  async update(
    tenantId: string,
    id: string,
    input: { name?: unknown; parentId?: string | null; mobileIconUrl?: string | null; showOn?: Partial<ShowOn> },
    hasParentId: boolean
  ) {
    await this.db.transaction(async (client) => {
      const rows = await this.loadRows(client, tenantId);
      const plan = planUpdate(rows, id, { name: input.name, parentId: input.parentId, hasParentId });
      const sets = ['name = $1', 'parent_id = $2'];
      const params: any[] = [plan.name, plan.parentId];
      if (input.mobileIconUrl !== undefined) {
        params.push(input.mobileIconUrl);
        sets.push(`mobile_icon_url = $${params.length}`);
      }
      for (const [key, col] of [['pos', 'show_on_pos'], ['reports', 'show_on_reports'], ['mobile', 'show_on_mobile']] as const) {
        if (input.showOn && typeof input.showOn[key] === 'boolean') {
          params.push(input.showOn[key]);
          sets.push(`${col} = $${params.length}`);
        }
      }
      params.push(id, tenantId);
      await client.query(
        `UPDATE categories SET ${sets.join(', ')}, updated_at = NOW()
         WHERE id = $${params.length - 1} AND tenant_id = $${params.length} AND type = 'product'`,
        params
      );
      if (!plan.parentChanged) return;
      const was = rows.find((r) => r.id === id)!;
      if (plan.parentId && was.parent_id) {
        // Sub moved to another main: its items keep the sub, only the main changes.
        await client.query(
          `UPDATE shop_products SET category_id = $1, updated_at = NOW() WHERE tenant_id = $2 AND subcategory_id = $3`,
          [plan.parentId, tenantId, id]
        );
      } else if (plan.parentId) {
        // A main (without subs) became a sub.
        await client.query(
          `UPDATE shop_products SET category_id = $1, subcategory_id = $2, updated_at = NOW()
           WHERE tenant_id = $3 AND category_id = $2`,
          [plan.parentId, id, tenantId]
        );
      } else {
        // A sub became a main.
        await client.query(
          `UPDATE shop_products SET category_id = $1, subcategory_id = NULL, updated_at = NOW()
           WHERE tenant_id = $2 AND subcategory_id = $1`,
          [id, tenantId]
        );
      }
    });
  }

  private async applyProductMoves(
    client: any,
    tenantId: string,
    moves: { from: string; asSub: boolean; to: { categoryId: string | null; subcategoryId: string | null } }[]
  ): Promise<number> {
    let moved = 0;
    for (const m of moves) {
      const where = m.asSub ? 'subcategory_id = $4' : 'category_id = $4';
      const res = await client.query(
        `UPDATE shop_products SET category_id = $1, subcategory_id = $2, updated_at = NOW()
         WHERE tenant_id = $3 AND ${where} RETURNING id`,
        [m.to.categoryId, m.to.subcategoryId, tenantId, m.from]
      );
      moved += Array.isArray(res) ? res.length : 0;
    }
    return moved;
  }

  async merge(tenantId: string, sourceId: string, targetId: string) {
    return this.db.transaction(async (client) => {
      const plan = planMerge(await this.loadRows(client, tenantId), sourceId, targetId);
      for (const r of plan.reparent) {
        await client.query(`UPDATE categories SET parent_id = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3`, [
          r.parentId,
          r.id,
          tenantId,
        ]);
      }
      let moved = 0;
      if (plan.mainMove) {
        // Main → main: products keep their sub (reparented above, or remapped to a same-named twin below).
        const res = await client.query(
          `UPDATE shop_products SET category_id = $1, updated_at = NOW() WHERE tenant_id = $2 AND category_id = $3 RETURNING id`,
          [plan.mainMove.to, tenantId, plan.mainMove.from]
        );
        moved += Array.isArray(res) ? res.length : 0;
      }
      moved += await this.applyProductMoves(client, tenantId, plan.productMoves);
      for (const id of [...plan.alsoArchive, ...plan.archive]) {
        await client.query(
          `UPDATE categories SET archived_at = NOW(), merged_into_id = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3`,
          [id === sourceId ? targetId : null, id, tenantId]
        );
      }
      return { moved, archived: [...plan.alsoArchive, ...plan.archive] };
    });
  }

  async archive(tenantId: string, id: string, moveItemsTo?: string | null) {
    return this.db.transaction(async (client) => {
      const countRows = await client.query(
        `SELECT COUNT(*) AS n FROM shop_products p WHERE p.tenant_id = $1 AND ${PRODUCT_IN_CATEGORY}`,
        [tenantId, id]
      );
      const plan = planArchive(await this.loadRows(client, tenantId), id, Number(countRows[0]?.n) || 0, moveItemsTo);
      const moved = await this.applyProductMoves(client, tenantId, plan.productMoves);
      for (const cid of plan.archive) {
        await client.query(`UPDATE categories SET archived_at = NOW(), updated_at = NOW() WHERE id = $1 AND tenant_id = $2`, [
          cid,
          tenantId,
        ]);
      }
      return { moved, archived: plan.archive };
    });
  }

  async restore(tenantId: string, id: string) {
    await this.db.transaction(async (client) => {
      assertCanRestore(await this.loadRows(client, tenantId), id);
      await client.query(
        `UPDATE categories SET archived_at = NULL, merged_into_id = NULL, updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId]
      );
    });
  }

  async assign(tenantId: string, productIds: unknown, targetId: string | null) {
    const ids = Array.isArray(productIds) ? [...new Set(productIds.map(String).filter(Boolean))] : [];
    if (!ids.length) throw new CategoryRuleError('Select at least one item.');
    if (ids.length > 5000) throw new CategoryRuleError('Assign at most 5,000 items at a time.');
    return this.db.transaction(async (client) => {
      const to = assignmentFor(await this.loadRows(client, tenantId, false), targetId);
      let assigned = 0;
      for (const pid of ids) {
        const res = await client.query(
          `UPDATE shop_products SET category_id = $1, subcategory_id = $2, updated_at = NOW()
           WHERE tenant_id = $3 AND id = $4 RETURNING id`,
          [to.categoryId, to.subcategoryId, tenantId, pid]
        );
        assigned += Array.isArray(res) ? res.length : 0;
      }
      return { assigned };
    });
  }

  /** Soft delete for empty, never-used categories only (the UI uses Archive). */
  async remove(tenantId: string, id: string) {
    const rows = await this.loadRows(this.db, tenantId);
    const c = rows.find((r) => r.id === id);
    if (!c) {
      const err = new CategoryRuleError('Category not found or already deleted.');
      err.statusCode = 404;
      throw err;
    }
    if (rows.some((r) => r.parent_id === id)) {
      throw new CategoryRuleError('This category has sub-categories. Move or archive them first.');
    }
    const countRows = await this.db.query(
      `SELECT COUNT(*) AS n FROM shop_products p WHERE p.tenant_id = $1 AND ${PRODUCT_IN_CATEGORY}`,
      [tenantId, id]
    );
    const n = Number(countRows[0]?.n) || 0;
    if (n > 0) {
      throw new CategoryRuleError(
        `This category cannot be deleted because ${n} product(s) still reference it. Move those products to another category first.`
      );
    }
    await this.db.query(
      `UPDATE categories SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND tenant_id = $2 AND type = 'product'`,
      [id, tenantId]
    );
  }

  /** Detail KPIs: items, sales in the last `days` (sale-line snapshots), stock value at cost, low / out. */
  async stats(tenantId: string, id: string, days = 30) {
    const unc = id === UNCATEGORISED_ID;
    const inCat = unc ? 'p.category_id IS NULL' : PRODUCT_IN_CATEGORY;
    const params = unc ? [tenantId] : [tenantId, id];
    const since = new Date(Date.now() - Math.max(1, Math.min(days, 366)) * 86_400_000).toISOString();
    const [stock, sales, totals] = await Promise.all([
      this.db.query(
        `WITH prods AS (
           SELECT p.id, COALESCE(p.reorder_point, 0) AS reorder_point,
                  COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0) AS unit_cost
           FROM shop_products p WHERE p.tenant_id = $1 AND ${inCat} AND ${ACTIVE_PRODUCT}
         ), stock AS (
           SELECT i.product_id, SUM(i.quantity_on_hand) AS qty
           FROM shop_inventory i JOIN prods ON prods.id = i.product_id
           WHERE i.tenant_id = $1 GROUP BY i.product_id
         )
         SELECT COUNT(*) AS items,
                ROUND(COALESCE(SUM(COALESCE(s.qty, 0) * prods.unit_cost), 0), 2) AS stock_value,
                SUM(CASE WHEN COALESCE(s.qty, 0) <= 0 THEN 1 ELSE 0 END) AS out_count,
                SUM(CASE WHEN COALESCE(s.qty, 0) > 0 AND COALESCE(s.qty, 0) <= prods.reorder_point THEN 1 ELSE 0 END) AS low_count
         FROM prods LEFT JOIN stock s ON s.product_id = prods.id`,
        params
      ),
      this.db.query(
        `SELECT ROUND(COALESCE(SUM(si.subtotal), 0), 2) AS sales
         FROM shop_sale_items si
         JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
         LEFT JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
         WHERE si.tenant_id = $1 AND s.status = 'Completed' AND s.created_at >= $${params.length + 1}
           AND ${
             unc
               ? `((si.category_snapshot_source IS NOT NULL AND si.category_id_at_sale IS NULL)
                  OR (si.category_snapshot_source IS NULL AND p.category_id IS NULL))`
               : `((si.category_snapshot_source IS NOT NULL AND (si.category_id_at_sale = $2 OR si.subcategory_id_at_sale = $2))
                  OR (si.category_snapshot_source IS NULL AND ${PRODUCT_IN_CATEGORY}))`
           }`,
        [...params, since]
      ),
      this.db.query(`SELECT COUNT(*) AS n FROM shop_products p WHERE p.tenant_id = $1 AND ${ACTIVE_PRODUCT}`, [tenantId]),
    ]);
    const items = Number(stock[0]?.items) || 0;
    const allItems = Number(totals[0]?.n) || 0;
    return {
      items,
      sales30d: Number(sales[0]?.sales) || 0,
      itemSharePct: allItems ? Math.round((items / allItems) * 100) : 0,
      stockValue: Number(stock[0]?.stock_value) || 0,
      lowCount: Number(stock[0]?.low_count) || 0,
      outCount: Number(stock[0]?.out_count) || 0,
      days,
    };
  }
}

let instance: CategoryService | null = null;
export function getCategoryService(): CategoryService {
  if (!instance) instance = new CategoryService();
  return instance;
}
