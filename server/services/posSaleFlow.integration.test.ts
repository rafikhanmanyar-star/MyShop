/**
 * UAT regression (Simple): create SKU → purchase stock → the POS catalog lists it with that stock → sell it.
 * The server half of client/src/components/shop/pos/posCatalogFreshness.test.tsx: the POS catalog API (GET
 * /shop/inventory/skus?forPos=1, cached per tenant for 25 s) must return the new SKU and its purchased stock
 * straight away, and the sale must move stock, cash and the books. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, purchase, services, Shop } from './corrections/test/kit.js';
import { figures, sellLines, terminal } from './corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('POS: create SKU → purchase → POS catalog → sale (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop | undefined;
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
  });
  afterAll(async () => {
    await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  // Exactly what POS asks for (InventoryContext): no skipCache, so a stale cached list would show here.
  const posCatalog = async (tenantId: string) =>
    ((await S.shop.listInventorySkus(tenantId, { page: 1, limit: 10000, forPos: true })) as { items: any[] }).items;

  it('the new SKU is in the POS catalog with its purchased stock, sells, and stock/sale/ledger agree', async () => {
    s = await createShop(S.db, 'pos-flow');
    const t = await terminal(S.db, s);
    expect(await posCatalog(s.tenantId)).toEqual([]); // POS opened on the empty shop (and the empty list is cached)

    const created = await S.shop.createProduct(s.tenantId, {
      name: 'Jaran', sku: 'SKU-1773423368404', barcode: '8961014265736', retail_price: 120, cost_price: 100, unit: 'pcs', created_by: s.owner,
    });
    const id = (created as { id: string }).id;
    const afterCreate = await posCatalog(s.tenantId);
    expect(afterCreate.map((r) => [r.name, Number(r.on_hand), r.sales_deactivated])).toEqual([['Jaran', 0, false]]);

    await purchase(S.procurement, s, [{ productId: id, qty: 161, cost: 100 }]);
    const [row] = await posCatalog(s.tenantId);
    expect(row).toMatchObject({ id, name: 'Jaran', barcode: '8961014265736', retail_price: '120.00', sales_deactivated: false });
    expect(Number(row.on_hand)).toBe(161);
    expect(Number(row.available)).toBe(161);
    expect(row.warehouse_sellable).toEqual({ [s.warehouseId]: 161 });

    const f0 = await figures(S.db, s);
    const sale = await sellLines(S.shop, s, [[id, 1, 120]], { terminalId: t });
    const f1 = await figures(S.db, s);
    expect(f1.onHand - f0.onHand).toBe(-1);
    expect(f1.batches - f0.batches).toBe(-1);
    expect(f1.cash - f0.cash).toBe(120);
    expect(f1.gl.sales - f0.gl.sales).toBe(-120); // revenue credited
    expect(f1.gl.cash - f0.gl.cash).toBe(120);
    expect(f1.gl.cogs - f0.gl.cogs).toBe(100); // at the purchase cost
    expect(f1.gl.inventory - f0.gl.inventory).toBe(-100);
    const [saleRow] = await S.db.query(`SELECT grand_total, status FROM shop_sales WHERE id = $1`, [sale]);
    expect(saleRow).toMatchObject({ grand_total: '120.00', status: 'Completed' });
    expect(Number((await posCatalog(s.tenantId))[0].on_hand)).toBe(160);
    await assertBooks(S.db, s.tenantId);
  });
});
