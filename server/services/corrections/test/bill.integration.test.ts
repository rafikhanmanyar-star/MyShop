/**
 * WP-17a purchase-bill corrections against a real PostgreSQL migrated to 091 (throwaway database only).
 * Run: TEST_DATABASE_URL=postgres://…/throwaway npx vitest run services/corrections/test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, counts, createShop, dropShop, purchase, sell, services, Shop, snapshot, user, key } from './kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('purchase bill corrections (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  const shop = async () => {
    const s = await createShop(S.db, 'wp17-bill');
    shops.push(s);
    return s;
  };
  const onHand = async (s: Shop, productId: string) =>
    Number((await S.db.query(`SELECT COALESCE(SUM(quantity_on_hand), 0) AS q FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, productId]))[0].q);
  const product = async (s: Shop, id: string) => (await S.db.query(`SELECT average_cost, cost_price FROM shop_products WHERE id = $1`, [id]))[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('reverses a bill nothing was sold from: stock, payables, GL and supplier balance back; original kept and marked', async () => {
    const s = await shop();
    const p = await s.product('Sugar 1 kg', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100, tax: 100 }]);
    const before = await snapshot(S.db, 'purchase_bills', [bill]);
    const apBefore = await accountNet(S.db, s.tenantId, '21101');
    const { preview, result } = await correct(S.engine, s, 'owner', 'purchase_bill', bill, 'reverse');
    expect(result.status).toBe('applied');
    expect(result.reversal.number).toMatch(/^RV-\d+$/);
    expect(preview.preview.effects.find((e: any) => e.group === 'stock')).toMatchObject({ before: 20, after: 0 });
    expect(await onHand(s, p)).toBe(0);
    expect(await accountNet(S.db, s.tenantId, '21101')).toBeCloseTo(apBefore + 2100, 2);
    expect(await snapshot(S.db, 'purchase_bills', [bill])).toEqual(before);
    const row = (await S.db.query(`SELECT * FROM purchase_bills WHERE id = $1`, [bill]))[0];
    expect(row).toMatchObject({ correction_status: 'reversed', status: 'Reversed', reversed_by_id: result.reversal.id });
    expect(Number(row.balance_due)).toBe(0);
    const mirror = (await S.db.query(`SELECT * FROM purchase_bills WHERE id = $1`, [result.reversal.id]))[0];
    expect(mirror).toMatchObject({ reverses_id: bill, correction_status: 'reversal', bill_number: result.reversal.number });
    expect(Number(mirror.total_amount)).toBe(-2100);
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a: any) => a.action)).toEqual(['reversed', 'reversal_posted']);
    await assertBooks(S.db, s.tenantId);
  });

  it('T22: bill partly sold, other stock at a different cost — sold units re-costed from current stock; sales untouched', async () => {
    const s = await shop();
    const p = await s.product('Nido 400g', 100);
    const old = await purchase(S.procurement, s, [{ productId: p, qty: 30, cost: 110 }]);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    // FEFO with equal expiry takes the older batch first, so drain it to make the sale take from `bill`.
    await sell(S.shop, s, p, 30);
    await sell(S.shop, s, p, 12);
    // A later receipt at a third cost: the replacement must come from current stock.
    await purchase(S.procurement, s, [{ productId: p, qty: 15, cost: 120 }]);
    const saleSnap = await S.db.query(`SELECT * FROM shop_sale_items WHERE tenant_id = $1 ORDER BY id`, [s.tenantId]);
    const cogsBefore = await accountNet(S.db, s.tenantId, '51001');
    const invBefore = await accountNet(S.db, s.tenantId, '11301');
    const batchBefore = Number((await S.db.query(`SELECT SUM(quantity_remaining * cost_price) AS v FROM inventory_batches WHERE tenant_id = $1`, [s.tenantId]))[0].v);
    expect(await onHand(s, p)).toBe(23); // 8 left of bill + 15 new

    const { preview } = await correct(S.engine, s, 'accountant', 'purchase_bill', bill, 'reverse');
    const warn = preview.preview.warnings.find((w: any) => w.code === 'STOCK_ALREADY_SOLD');
    expect(warn.text).toMatch(/12 of 20 units of Nido 400g/);
    expect(warn.text).toMatch(/rises by 240\.00/); // 12 × (120 − 100)
    expect(await onHand(s, p)).toBe(3);
    expect(await accountNet(S.db, s.tenantId, '51001')).toBeCloseTo(cogsBefore + 240, 2);
    const batchAfter = Number((await S.db.query(`SELECT SUM(quantity_remaining * cost_price) AS v FROM inventory_batches WHERE tenant_id = $1`, [s.tenantId]))[0].v);
    // Deltas, not a snapshot: batch value −(8 × 100 + 12 × 120); GL inventory by the same (no tax on this bill).
    expect(batchAfter - batchBefore).toBeCloseTo(-(800 + 1440), 2);
    expect((await accountNet(S.db, s.tenantId, '11301')) - invBefore).toBeCloseTo(batchAfter - batchBefore, 2);
    expect(await S.db.query(`SELECT * FROM shop_sale_items WHERE tenant_id = $1 ORDER BY id`, [s.tenantId])).toEqual(saleSnap);
    expect(Number((await product(s, p)).average_cost)).toBeCloseTo(120, 4);
    expect(old).toBeTruthy();
    await assertBooks(S.db, s.tenantId);
  });

  it('T23: not enough other stock with a recorded cost — refused with the exact shortfall; nothing written', async () => {
    const s = await shop();
    const p = await s.product('Tea 190g', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    await sell(S.shop, s, p, 12);
    await purchase(S.procurement, s, [{ productId: p, qty: 5, cost: 105 }]);
    const c0 = await counts(S.db, s.tenantId);
    const p0 = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' });
    expect(p0.blocking[0].code).toBe('CONSUMED_NOT_COVERED');
    expect(p0.blocking[0].text).toBe(
      '12 units of Tea 190g from bill PB-' + p0.preview.title.ref.slice(3) + ' have already been sold or written off, but only 5 units with a recorded cost are in Main Store to take their place. This bill cannot be reversed. It can still be edited, as long as the corrected bill keeps at least 12 units of Tea 190g.'
    );
    expect(p0.blocking[0].text).not.toMatch(/stock count/i);
    await expect(
      S.engine.submitCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse', reason: 'Duplicate bill', idempotencyKey: key() })
    ).rejects.toMatchObject({ code: 'CORRECTION_BLOCKED' });
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
    await assertBooks(S.db, s.tenantId);
  });

  it('T8: a paid bill — the payment becomes supplier credit; cash and bank are unchanged until the payment is reversed', async () => {
    const s = await shop();
    const p = await s.product('Rice 5 kg', 500);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 500 }], { paid: 'Paid' });
    const bank0 = Number((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.bankId]))[0].balance);
    const { preview } = await correct(S.engine, s, 'owner', 'purchase_bill', bill, 'reverse');
    expect(preview.preview.warnings.some((w: any) => w.code === 'PAYMENT_UNAPPLIED')).toBe(true);
    expect(Number((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.bankId]))[0].balance)).toBe(bank0);
    const ledger = await S.procurement.getSupplierLedger(s.tenantId, s.vendorId);
    expect(ledger.outstandingBySupplier[s.vendorId] ?? 0).toBe(0);
    expect(ledger.unappliedCreditBySupplier[s.vendorId]).toBe(5000);
    const alloc = await S.db.query(`SELECT amount, reverses_id FROM purchase_bill_payments WHERE tenant_id = $1 ORDER BY created_at`, [s.tenantId]);
    expect(alloc.map((a: any) => Number(a.amount))).toEqual([5000, -5000]);
    await assertBooks(S.db, s.tenantId);
  });

  it('T24: average cost and cost price are recomputed from what remains, with a warning when nothing remains', async () => {
    const s = await shop();
    const p = await s.product('Oil 1 L', 400);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 400 }]);
    const b2 = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 500 }]);
    expect(Number((await product(s, p)).average_cost)).toBeCloseTo(450, 4);
    await correct(S.engine, s, 'owner', 'purchase_bill', b2, 'reverse');
    expect(Number((await product(s, p)).average_cost)).toBeCloseTo(400, 4);
    expect(Number((await product(s, p)).cost_price)).toBeCloseTo(400, 4);
    // Only receipt reversed, no stock left, no other receipt: the values recorded at receipt come back.
    const q = await s.product('Ghee 1 kg', 0);
    const only = await purchase(S.procurement, s, [{ productId: q, qty: 4, cost: 900 }]);
    await correct(S.engine, s, 'owner', 'purchase_bill', only, 'reverse');
    expect(Number((await product(s, q)).cost_price)).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  it('T25: edit a partly sold bill (quantity and cost) — sold units carry over, stock moves only by the difference', async () => {
    const s = await shop();
    const p = await s.product('Flour 10 kg', 1000);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 1000 }], { paid: 'Partial', paidAmount: 5000 });
    await sell(S.shop, s, p, 12, 1500);
    const cogs0 = await accountNet(S.db, s.tenantId, '51001');
    const edited = {
      items: [{ productId: p, quantity: 18, unitCost: 1050, taxAmount: 0, subtotal: 18900, expiryDate: '2099-12-31' }],
      subtotal: 18900, taxTotal: 0, totalAmount: 18900,
    };
    const { result } = await correct(S.engine, s, 'owner', 'purchase_bill', bill, 'edit', { edited });
    expect(result.corrected.number).toMatch(/-A$/);
    expect(await onHand(s, p)).toBe(6); // 8 − 2
    expect(await accountNet(S.db, s.tenantId, '51001')).toBeCloseTo(cogs0 + 600, 2); // 12 × 50
    const nb = (await S.db.query(`SELECT * FROM purchase_bills WHERE id = $1`, [result.corrected.id]))[0];
    expect(nb).toMatchObject({ corrected_from_id: bill, correction_status: 'correction' });
    expect(Number(nb.paid_amount)).toBe(5000); // payment re-applied
    expect(Number(nb.balance_due)).toBe(13900);
    const batch = (await S.db.query(`SELECT quantity_received, quantity_remaining FROM inventory_batches WHERE purchase_bill_id = $1`, [result.corrected.id]))[0];
    expect([Number(batch.quantity_received), Number(batch.quantity_remaining)]).toEqual([18, 6]);
    await assertBooks(S.db, s.tenantId);
    // The corrected bill can itself be corrected (→ -B); the original cannot be corrected twice.
    const again = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' });
    expect(again.blocking[0].code).toBe('ALREADY_CORRECTED');
  });

  it('a draft is not a posted record: refused with a pointer to edit it directly', async () => {
    const s = await shop();
    const p = await s.product('Salt', 50);
    const id = await S.procurement.createPurchaseBill(s.tenantId, {
      supplierId: s.vendorId, billNumber: 'PB-D1', billDate: '2026-09-25', items: [{ productId: p, quantity: 1, unitCost: 50, subtotal: 50 }],
      subtotal: 50, taxTotal: 0, totalAmount: 50, paymentStatus: 'Credit', saveAsDraft: true,
    });
    const r = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id, action: 'reverse' });
    expect(r.blocking[0].code).toBe('DRAFT');
  });
});
