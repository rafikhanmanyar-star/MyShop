/**
 * WP-20 integration test against a real, already-migrated PostgreSQL (never production).
 * Run: TEST_DATABASE_URL=postgres://…/throwaway npx vitest run services/categories/categoryHistory.integration.test.ts
 * Creates its own tenant and removes it afterwards (tenant FKs cascade).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const tenantId = `wp20-it-${Date.now()}`;

describe.skipIf(!url)('category history, merge and totals (real PostgreSQL)', () => {
  let db: any;
  let svc: any;
  let run: any;
  let snap: any;
  const ids: Record<string, string> = {};
  const lastMonth = new Date(Date.now() - 35 * 86_400_000);
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const from = ymd(new Date(lastMonth.getTime() - 86_400_000));
  const to = ymd(new Date(lastMonth.getTime() + 86_400_000));

  const report = async (slug: string) => {
    const r = await run.runReportDataQuery('sales', slug, { tenantId, dateFrom: from, dateTo: to, limit: 100, offset: 0 });
    return r as { rows: [string, number, number?][]; notes?: string[] };
  };
  const byName = (rows: [string, number, number?][]) => Object.fromEntries(rows.map((r) => [r[0], Number(r[1])]));
  const total = (rows: [string, number, number?][]) => rows.reduce((a, r) => a + Number(r[1]), 0);

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    ({ getDatabaseService: db } = await import('../databaseService.js'));
    db = db();
    svc = (await import('./categoryService.js')).getCategoryService();
    run = await import('../reporting/reportQueryRunner.js');
    snap = await import('./categorySnapshot.js');
    await db.query(`INSERT INTO tenants (id, name, email) VALUES ($1, 'WP-20 IT', $2)`, [tenantId, `${tenantId}@example.invalid`]);
    ids.grocery = await svc.create(tenantId, { name: 'Grocery' });
    ids.bev = await svc.create(tenantId, { name: 'Beverages' });
    ids.tea = await svc.create(tenantId, { name: 'Tea', parentId: ids.grocery });
    ids.chai = await svc.create(tenantId, { name: 'Chai', parentId: ids.grocery });
    const product = async (key: string, cat: string, sub: string | null) => {
      const r = await db.query(
        `INSERT INTO shop_products (tenant_id, name, sku, category_id, subcategory_id, retail_price, cost_price)
         VALUES ($1, $2, $3, $4, $5, 100, 60) RETURNING id`,
        [tenantId, key, `${tenantId}-${key}`, cat, sub]
      );
      ids[key] = r[0].id;
    };
    await product('p_tea', ids.grocery, ids.tea);
    await product('p_chai', ids.grocery, ids.chai);
    await product('p_cola', ids.bev, null);
    await product('p_legacy', ids.bev, null);

    const sale = await db.query(
      `INSERT INTO shop_sales (tenant_id, sale_number, subtotal, tax_total, discount_total, grand_total, total_paid, change_due,
         payment_method, status, created_at)
       VALUES ($1, $2, 1000, 0, 0, 1000, 1000, 0, 'Cash', 'Completed', $3) RETURNING id`,
      [tenantId, `${tenantId}-S1`, lastMonth.toISOString()]
    );
    const line = async (key: string, subtotal: number, withSnapshot: boolean) => {
      const c = withSnapshot
        ? await snap.fetchSaleLineCategorySnapshot(db, tenantId, ids[key])
        : { categoryId: null, categoryName: null, subcategoryId: null, subcategoryName: null };
      await db.query(
        `INSERT INTO shop_sale_items (tenant_id, sale_id, product_id, quantity, unit_price, subtotal,
           category_id_at_sale, category_name_at_sale, subcategory_id_at_sale, subcategory_name_at_sale, category_snapshot_source)
         VALUES ($1, $2, $3, 1, $4, $4, $5, $6, $7, $8, $9)`,
        [tenantId, sale[0].id, ids[key], subtotal, c.categoryId, c.categoryName, c.subcategoryId, c.subcategoryName, withSnapshot ? 'sale' : null]
      );
    };
    await line('p_tea', 300, true);
    await line('p_chai', 200, true);
    await line('p_cola', 400, true);
    await line('p_legacy', 100, false); // a pre-089 line, filled by the migration's backfill below

    const migration = fs.readFileSync(path.resolve(__dirname, '../../migrations/089-categories-archive-and-sale-snapshot.sql'), 'utf8');
    const backfill = migration.slice(migration.indexOf('UPDATE shop_sale_items si SET'));
    await db.query(backfill);
  });

  afterAll(async () => {
    if (db) await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
  });

  it('backfill fills only missing snapshots and labels them as approximate', async () => {
    const rows = await db.query(
      `SELECT p.name, si.category_name_at_sale, si.category_snapshot_source FROM shop_sale_items si
       JOIN shop_products p ON p.id = si.product_id WHERE si.tenant_id = $1 ORDER BY p.name`,
      [tenantId]
    );
    expect(rows.map((r: any) => [r.name, r.category_name_at_sale, r.category_snapshot_source])).toEqual([
      ['p_chai', 'Grocery', 'sale'],
      ['p_cola', 'Beverages', 'sale'],
      ['p_legacy', 'Beverages', 'backfill'],
      ['p_tea', 'Grocery', 'sale'],
    ]);
    expect((await report('sales-by-category')).notes?.[0]).toMatch(/approximate/);
  });

  it('merging keeps last month under the old names and never changes totals (brief §10.5)', async () => {
    const before = await report('sales-by-category');
    expect(byName(before.rows)).toEqual({ Grocery: 500, Beverages: 500 });

    const sub = await svc.merge(tenantId, ids.chai, ids.tea); // sub → sub
    expect(sub.moved).toBe(1);
    const main = await svc.merge(tenantId, ids.bev, ids.grocery); // main → main
    expect(main.moved).toBe(2);

    const after = await report('sales-by-category');
    expect(byName(after.rows)).toEqual({ Grocery: 500, Beverages: 500 });
    expect(total(after.rows)).toBe(total(before.rows));
    const mix = await report('product-mix-analysis');
    expect(total(mix.rows)).toBe(1000);

    const lines = await db.query(
      `SELECT subcategory_name_at_sale FROM shop_sale_items WHERE tenant_id = $1 AND product_id = $2`,
      [tenantId, ids.p_chai]
    );
    expect(lines[0].subcategory_name_at_sale).toBe('Chai');
    const prod = await db.query(`SELECT category_id, subcategory_id FROM shop_products WHERE id = $1`, [ids.p_chai]);
    expect(prod[0]).toEqual({ category_id: ids.grocery, subcategory_id: ids.tea });
    const archived = await db.query(`SELECT id, merged_into_id FROM categories WHERE tenant_id = $1 AND archived_at IS NOT NULL ORDER BY name`, [tenantId]);
    expect(archived).toEqual([
      { id: ids.bev, merged_into_id: ids.grocery },
      { id: ids.chai, merged_into_id: ids.tea },
    ]);
  });

  it('a new sale after the merge is recorded under the kept category', async () => {
    const c = await snap.fetchSaleLineCategorySnapshot(db, tenantId, ids.p_cola);
    expect(c).toEqual({ categoryId: ids.grocery, categoryName: 'Grocery', subcategoryId: null, subcategoryName: null });
  });

  it('"Show on · Reports" off folds the category into Other categories with the same total', async () => {
    await svc.update(tenantId, ids.grocery, { showOn: { reports: false } }, false);
    const r = await report('sales-by-category');
    expect(byName(r.rows)).toEqual({ 'Other categories': 500, Beverages: 500 });
    expect(total(r.rows)).toBe(1000);
    await svc.update(tenantId, ids.grocery, { showOn: { reports: true } }, false);
  });

  it('archive requires a destination and moves items; the stats endpoint reads snapshots', async () => {
    await expect(svc.archive(tenantId, ids.tea)).rejects.toThrow(/Choose where they go/);
    const res = await svc.archive(tenantId, ids.tea, 'uncategorised');
    expect(res.moved).toBe(2);
    const stats = await svc.stats(tenantId, ids.grocery, 60);
    expect(stats.sales30d).toBe(500);
    expect(stats.items).toBe(2);
  });
});
