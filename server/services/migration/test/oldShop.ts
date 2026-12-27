/**
 * A realistic "old MyShop" for the migration tests, built through the real services (purchase bills, sales, stock adjustments) on a
 * throwaway PostgreSQL: batched stock with different costs and expiries that a sale has partly consumed (so average cost and the batch
 * layers really differ), stock held without batches, an inactive item with stock, a second store, shared and missing pictures.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createShop, purchase, sell, type Shop } from '../../corrections/test/kit.js';

export const jpeg = (seed: number, size = 64) => {
  const body = Buffer.alloc(size, seed & 0xff);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), body, Buffer.from([0xff, 0xd9])]);
};
export const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('payload-bytes'), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);

export interface OldShop {
  shop: Shop;
  store2: string;
  ids: Record<string, string>;
  /** the SKU codes */
  sku: Record<string, string>;
}

/** `uploadsRoot` is <cwd>/uploads of the test process. */
export async function buildOldShop(S: any, prefix: string, uploadsRoot: string): Promise<OldShop> {
  const shop = await createShop(S.db, prefix);
  const tid = shop.tenantId;
  const pdir = path.join(uploadsRoot, 'product');
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, `${prefix}-tapal.jpg`), jpeg(1));
  fs.writeFileSync(path.join(pdir, `${prefix}-tapal-copy.jpg`), jpeg(1)); // the same picture used by a second SKU
  fs.writeFileSync(path.join(pdir, `${prefix}-milk.png`), png());
  fs.writeFileSync(path.join(pdir, `${prefix}-cut.jpg`), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)])); // cut off: no end marker

  const cats = (await import('../../categories/categoryService.js')).getCategoryService();
  const bev = await cats.create(tid, { name: 'Beverages' });
  const tea = await cats.create(tid, { name: 'Tea', parentId: bev });

  const store2 = (await S.db.query(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, 'Upper Store', 'UPPER', TRUE) RETURNING id`, [tid]))[0].id;
  const sku = { tea: `${prefix}-TEA`, milk: `${prefix}-MLK`, rice: `${prefix}-RICE`, old: `${prefix}-OLD`, soap: `${prefix}-SOAP`, nopic: `${prefix}-NOPIC`, cut: `${prefix}-CUT`, dup: `${prefix}-TEA2` };
  const mk = async (name: string, s: string, cost: number, retail: number, extra: Record<string, unknown> = {}) =>
    (await S.shop.createProduct(tid, { name, sku: s, cost_price: cost, retail_price: retail, ...extra }) as any).id as string;
  const ids: Record<string, string> = {};
  ids.tea = await mk('Tapal Danedar 190g', sku.tea, 300, 350, { barcode: `${prefix}8961601`, subcategory_id: tea, image_url: `/uploads/product/${prefix}-tapal.jpg`, brand: 'Tapal', unit: 'pack' });
  ids.dup = await mk('Tapal Danedar 190g (case)', sku.dup, 300, 350, { category_id: bev, image_url: `/uploads/product/${prefix}-tapal-copy.jpg` });
  ids.milk = await mk('Milkpak 1L', sku.milk, 250, 290, { category_id: bev, image_url: `/uploads/product/${prefix}-milk.png` });
  ids.rice = await mk('Basmati rice 5kg', sku.rice, 1200, 1500, {});
  ids.old = await mk('Discontinued soap', sku.old, 40, 60, {});
  ids.soap = await mk('Lux soap', sku.soap, 55, 70, { image_url: `/uploads/product/${prefix}-gone.jpg` });
  ids.nopic = await mk('No picture, no stock', sku.nopic, 10, 20, {});
  ids.cut = await mk('Cut-off picture', sku.cut, 15, 25, { image_url: `/uploads/product/${prefix}-cut.jpg` });

  // batched stock: tea bought twice at different costs and expiries; a sale then consumes part of the first-expiring batch
  await purchase(S.procurement, shop, [{ productId: ids.tea, qty: 40, cost: 280, expiry: '2099-06-30' }]);
  await purchase(S.procurement, shop, [{ productId: ids.tea, qty: 60, cost: 310, expiry: '2099-12-31' }, { productId: ids.milk, qty: 30, cost: 245, expiry: '2099-09-30' }]);
  await sell(S.shop, shop, ids.tea, 15);
  // stock without batches: set by a stock adjustment (the way an Excel stock count does it)
  await S.shop.adjustInventory(tid, { productId: ids.rice, warehouseId: shop.warehouseId, quantity: 12, type: 'Adjustment', reason: 'count', userId: shop.owner });
  await S.shop.adjustInventory(tid, { productId: ids.rice, warehouseId: store2, quantity: 7, type: 'Adjustment', reason: 'count', userId: shop.owner });
  await S.shop.adjustInventory(tid, { productId: ids.old, warehouseId: shop.warehouseId, quantity: 9, type: 'Adjustment', reason: 'count', userId: shop.owner });
  await S.db.query(`UPDATE shop_products SET is_active = FALSE WHERE id = $1`, [ids.old]);
  await S.shop.adjustInventory(tid, { productId: ids.soap, warehouseId: shop.warehouseId, quantity: 20, type: 'Adjustment', reason: 'count', userId: shop.owner });
  return { shop, store2, ids, sku };
}
