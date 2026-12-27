/**
 * Test fixture: a realistic small shop built through the real services (purchases, sales, shifts, khata, expenses) plus the awkward facts a
 * real source has: a user name that collides with the destination owner, a terminal code that collides with the active Standalone terminal,
 * a stale reservation, a shift left open, a closed historical shift with counted cash, pictures of every kind, an unbalanced journal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createShop, purchase, type Shop } from '../../../corrections/test/kit.js';
import { sellLines, terminal } from '../../../corrections/test/saleKit.js';

export const jpeg = (seed: number, n = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, seed), Buffer.from([0xff, 0xd9])]);
export const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('payload'), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);

export interface ShopInfo { sale: string; bill: string; contact: string; branch: string; user: string; journal: string; movement: string; terminal: string; shift: string; warehouse: string }

type Services = any;

export async function buildShop(S: Services, tag: string, opts: { collisions?: boolean } = {}): Promise<{ shop: Shop; info: ShopInfo }> {
  const s = await createShop(S.db, `fbrs-${tag}`);
  const t = s.tenantId;
  await S.db.query(`UPDATE tenants SET name = 'Same Shop', company_name = 'Same Traders', slug = $2, timezone = 'Asia/Karachi', phone = '0300-1112223', logo_url = '/uploads/product/logo.png' WHERE id = $1`, [t, `same-shop-${tag}`]);
  const mk = async (sku: string, name: string, image: string | null, barcode: string | null) =>
    (await S.db.query(`INSERT INTO shop_products (tenant_id, name, sku, barcode, retail_price, cost_price, image_url) VALUES ($1, $2, $3, $4, 150, 100, $5) RETURNING id`, [t, name, sku, barcode, image]))[0].id as string;
  const rice = await mk('RICE-5KG', 'Basmati Rice 5kg ', '/uploads/product/rice.jpg', '8961601234567'); // a trailing space, as a real source has
  const rice2 = await mk('RICE-5KG-B', 'Basmati Rice 5kg (second)', '/uploads/product/rice.jpg', '8961601234567'); // same picture, same barcode (preserved as they are)
  const only = await mk(`ONLY-${tag.toUpperCase()}`, `ONLY-${tag.toUpperCase()} product`, `/uploads/product/only-${tag}.png`, null);
  await mk('ABS-1', 'Absolute address picture', 'https://old-shop.example.onrender.com/uploads/product/abs.jpg', null);
  await mk('MISSING-1', 'Picture that is gone', `/uploads/product/gone-${tag}.jpg`, null);
  await mk('CUT-1', 'Cut-off picture', `/uploads/product/cut-${tag}.jpg`, null);
  await purchase(S.procurement, s, [{ productId: rice, qty: 10, cost: 100 }, { productId: only, qty: 5, cost: 50 }, { productId: rice2, qty: 4, cost: 90 }], { paid: 'Paid' });
  const tm = await terminal(S.db, s);
  const shift = await S.shifts.startShift(t, s.cashier, tm, 0); // left OPEN: a historical open Cloud shift
  const sale = await sellLines(S.shop, s, [[rice, 1, 150]], { shiftId: shift.id, terminalId: tm });
  await sellLines(S.shop, s, [[only, 1, 90]], { shiftId: shift.id, terminalId: tm });
  await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, order_id) VALUES ($1, $2, 'debit', 150, $3)`, [t, s.customerId, sale]);
  await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount) VALUES ($1, $2, 'credit', 50)`, [t, s.customerId]);
  await S.db.query(`INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number) VALUES ($1, $2, '1000')`, [t, s.customerId]);
  const expAcc = await S.accounting.getOrCreateAccountByCode(t, '51001', 'Rent', 'Expense');
  const cat = (await S.db.query(`INSERT INTO expense_categories (tenant_id, name, account_id) VALUES ($1, 'Rent', $2) RETURNING id`, [t, expAcc]))[0].id;
  await S.db.query(`INSERT INTO expenses (tenant_id, category_id, amount, expense_date, account_id, description) VALUES ($1, $2, 1000, '2026-10-01', $3, 'Rent')`, [t, cat, expAcc]);
  // a closed historical shift with counted cash (the Standalone day must not suggest this drawer)
  await S.db.query(`INSERT INTO cashier_shifts (tenant_id, cashier_id, terminal_id, status, opening_cash, closing_cash_actual, closing_cash_expected, opening_time, closing_time) VALUES ($1, $2, $3, 'closed', 100, 777, 777, '2026-10-01 05:00:00', '2026-10-01 15:00:00')`, [t, s.cashier2, tm]);
  if (opts.collisions) {
    await S.db.query(`UPDATE users SET username = 'owner' WHERE id = $1`, [s.owner]); // collides with the destination owner
    await S.db.query(`UPDATE shop_terminals SET code = 'T-MAIN-01' WHERE id = $1`, [tm]); // collides with the active Standalone terminal
  }
  await S.db.query(`UPDATE shop_inventory SET quantity_reserved = 3 WHERE id = (SELECT id FROM shop_inventory WHERE tenant_id = $1 ORDER BY id LIMIT 1)`, [t]);
  // an unbalanced journal, as the real source has one (preserved, never repaired)
  await S.db.query(`UPDATE ledger_entries SET debit = debit + 10 WHERE id = (SELECT id FROM ledger_entries WHERE tenant_id = $1 AND debit > 0 ORDER BY id LIMIT 1)`, [t]);
  const one = async (sql: string) => (await S.db.query(sql, [t]))[0];
  return {
    shop: s,
    info: {
      sale, bill: (await one(`SELECT id FROM purchase_bills WHERE tenant_id = $1 LIMIT 1`)).id, contact: s.customerId,
      branch: (await one(`SELECT id FROM shop_branches WHERE tenant_id = $1 LIMIT 1`)).id, user: s.owner,
      journal: (await one(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_module = 'POS' LIMIT 1`)).id,
      movement: (await one(`SELECT id FROM shop_inventory_movements WHERE tenant_id = $1 AND type = 'Sale' LIMIT 1`)).id,
      terminal: tm, shift: shift.id, warehouse: s.warehouseId,
    },
  };
}

/** The source's `uploads` folder: shared, own, absolute-address, cut-off and foreign pictures. */
export function putFiles(uploads: string, tag: string): void {
  const dir = path.join(uploads, 'product');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n: string, b: Buffer) => fs.writeFileSync(path.join(dir, n), b);
  put('rice.jpg', jpeg(1)); put('logo.png', png()); put(`only-${tag}.png`, png()); put('abs.jpg', jpeg(3));
  put(`cut-${tag}.jpg`, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]));
}
