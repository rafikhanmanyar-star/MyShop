/**
 * WP-17b sign rules (migration 092; 17a §R.3), T36. On the four sale and return tables, ordinary amounts are
 * positive and negatives exist only on a reversal linked to its original in the same shop. A legacy row that breaks
 * the rule was flagged sign_exempt_legacy by the migration, stays readable and is refused as LEGACY_VALUES, never
 * guessed at. Throwaway PostgreSQL only; runs on the fresh and the older-records copies.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, services, Shop, user } from './kit.js';
import { returnLines, sellLines } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('sign rules on sales and returns (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  it('T36: negatives only on a linked reversal in the same shop; a flagged legacy row is refused as LEGACY_VALUES', async () => {
    const s = await createShop(S.db, 'wp17b-sign');
    shops.push(s);
    const other = await createShop(S.db, 'wp17b-sign');
    shops.push(other);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 2, 150]]);
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 1]], 'PARTIAL');
    const bad = (sql: string, params: unknown[]) => expect(S.db.query(sql, params)).rejects.toThrow(/ck_shop_sale|ck_shop_sales|fk_shop_sale|violates/);

    // An ordinary (unlinked) row with a negative amount.
    await bad(`UPDATE shop_sales SET grand_total = -1 WHERE id = $1`, [sale]);
    await bad(`UPDATE shop_sale_items SET quantity = -1 WHERE sale_id = $1`, [sale]);
    await bad(`UPDATE shop_sales_returns SET total_return_amount = -1 WHERE id = $1`, [ret]);
    await bad(`UPDATE shop_sales_return_items SET quantity = -1 WHERE sales_return_id = $1`, [ret]);
    // A "reversal" with positive amounts, or linked to another shop's sale.
    const ins = `INSERT INTO shop_sales (tenant_id, sale_number, subtotal, tax_total, discount_total, grand_total, total_paid, change_due, payment_method, status, reverses_id)
                 VALUES ($1, $2, $3, 0, 0, $3, 0, 0, 'Cash', 'Completed', $4)`;
    await bad(ins, [s.tenantId, 'RV-X1', 300, sale]);
    await bad(ins, [other.tenantId, 'RV-X2', -300, sale]);
    // Two reversals of the same original.
    await S.db.query(ins, [s.tenantId, 'RV-X3', -300, sale]);
    await bad(ins, [s.tenantId, 'RV-X4', -300, sale]);
    await S.db.query(`DELETE FROM shop_sales WHERE tenant_id = $1 AND sale_number = 'RV-X3'`, [s.tenantId]);

    // A legacy row (as the migration flags it): readable, and refused with its message.
    const legacy = await sellLines(S.shop, s, [[p, 1, 150]]);
    await S.db.query(`UPDATE shop_sales SET sign_exempt_legacy = TRUE, discount_total = -5 WHERE id = $1`, [legacy]);
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'sale', id: legacy, action: 'reverse' });
    expect(pv.blocking[0].code).toBe('LEGACY_VALUES');
    expect(pv.blocking[0].text).toMatch(/^Sale SALE-17B-\d+-\d+ was recorded with values today's rules do not allow/);
    expect((await S.shop.getSales(s.tenantId)).some((r: any) => r.id === legacy)).toBe(true);
  });

  it('T36: the migration flagged every existing row that breaks the rule, and changed no value (older-records copy)', async () => {
    // Existing tenants only: test shops of other files (built in parallel, some flagged on purpose) are left out.
    const notTest = "tenant_id !~ '^wp17[a-z0-9-]*-[0-9]{13}-[a-z0-9]{5}$'";
    const q = async (sql: string) => Number((await S.db.query(sql.replace('WHERE ', () => `WHERE ${notTest} AND `)))[0].n);
    // Unflagged rows that break the rule: none, on any copy.
    expect(await q(`SELECT COUNT(*) AS n FROM shop_sales WHERE NOT sign_exempt_legacy AND reverses_id IS NULL AND NOT (subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0 AND COALESCE(discount_total, 0) >= 0)`)).toBe(0);
    expect(await q(`SELECT COUNT(*) AS n FROM shop_sale_items WHERE NOT sign_exempt_legacy AND reverses_id IS NULL AND NOT (quantity > 0 AND unit_price >= 0 AND subtotal >= 0)`)).toBe(0);
    expect(await q(`SELECT COUNT(*) AS n FROM shop_sales_returns WHERE NOT sign_exempt_legacy AND reverses_id IS NULL AND NOT (total_return_amount > 0)`)).toBe(0);
    expect(await q(`SELECT COUNT(*) AS n FROM shop_sales_return_items WHERE NOT sign_exempt_legacy AND reverses_id IS NULL AND NOT (quantity > 0 AND total_price >= 0)`)).toBe(0);
    // Flagged rows keep the values they had (a flag is the only change the migration makes to them).
    expect(await q(`SELECT COUNT(*) AS n FROM shop_sales WHERE sign_exempt_legacy AND subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0 AND COALESCE(discount_total, 0) >= 0`)).toBe(0);
  });
});
