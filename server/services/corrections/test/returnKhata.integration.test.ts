/**
 * WP-17b defect fix (tracker §4): a return on a khata sale credits khata only when the refund is taken off the
 * customer's khata (ADJUSTMENT). A cash, bank or wallet refund used to credit khata as well, refunding the
 * customer twice. T6d: after each refund method, the khata balance equals receivables in the GL.
 * UAT F15: money back for a khata sale only up to what was paid for it (the T6d money refunds follow a payment).
 * Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, purchase, sell, services, Shop } from './kit.js';

import { readEdition } from '../../../config/edition.js';
import { terminal } from './saleKit.js';
const standalone = readEdition() !== 'cloud';
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('khata sale returns (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  const khataBalance = async (s: Shop) =>
    Number((await S.db.query(`SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS b FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`, [s.tenantId, s.customerId]))[0].b);

  it.each([
    ['CASH', 300, 700],
    ['BANK', 300, 700],
    ['WALLET', 300, 700],
    ['ADJUSTMENT', 300, 700],
  ])('T6d: khata sale of 1000, return of 300 refunded by %s — khata credit %d, khata balance %d = receivables GL', async (method, credit, balance) => {
    const s = await createShop(S.db, 'wp17b-rk');
    shops.push(s);
    if (standalone && method === 'CASH') await S.shifts.startShift(s.tenantId, s.cashier, await terminal(S.db, s), 0);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const sale = await sell(S.shop, s, p, 10, 100, 'Khata', s.customerId);
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale.id]))[0].id;
    if (method !== 'ADJUSTMENT') {
      // The customer paid 300 for this sale (by bank), so 300 can be refunded as money (UAT F15).
      const debit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
      await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 300, bankAccountId: s.bankId, applyToLedgerId: debit, userId: s.owner, userRole: 'admin' });
    }
    await S.returns.createReturn(s.tenantId, {
      originalSaleId: sale.id, returnType: 'PARTIAL', refundMethod: method as any, bankAccountId: method === 'BANK' ? s.bankId : null,
      items: [{ saleLineItemId: line, quantity: 3 }], userId: s.cashier,
    });
    const credits = await S.db.query(`SELECT amount FROM khata_ledger WHERE tenant_id = $1 AND type = 'credit'`, [s.tenantId]);
    expect(credits.reduce((a: number, r: any) => a + Number(r.amount), 0)).toBe(credit);
    expect(await khataBalance(s)).toBe(balance);
    expect(await accountNet(S.db, s.tenantId, '11201')).toBe(balance);
    await assertBooks(S.db, s.tenantId);
  });

  it('F15: money back for a khata sale only up to what was paid for it, after earlier refunds; the rest to khata', async () => {
    const s = await createShop(S.db, 'f15-rk');
    shops.push(s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const sale = await sell(S.shop, s, p, 10, 100, 'Khata', s.customerId);
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale.id]))[0].id;
    const debit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    const ret = (qty: number, refundMethod: string) => S.returns.createReturn(s.tenantId, {
      originalSaleId: sale.id, returnType: 'PARTIAL', refundMethod: refundMethod as any, bankAccountId: refundMethod === 'BANK' ? s.bankId : null,
      items: [{ saleLineItemId: line, quantity: qty }], userId: s.owner, userRole: 'admin',
    });
    const returns = async () => Number((await S.db.query(`SELECT COUNT(*) AS c FROM shop_sales_returns WHERE tenant_id = $1`, [s.tenantId]))[0].c);
    // Nothing paid: no money back; to khata is fine.
    await expect(ret(1, 'BANK')).rejects.toMatchObject({ code: 'KHATA_REFUND_EXCEEDS_PAID', message: /PKR 0 paid for it and PKR 0 already refunded, so at most PKR 0/ });
    expect(await returns()).toBe(0);
    await ret(1, 'ADJUSTMENT');
    // 250 paid (a payment on account, applied oldest-first): 200 back by bank is allowed, 300 is not.
    await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 250, bankAccountId: s.bankId, userId: s.owner, userRole: 'admin' });
    await expect(ret(3, 'BANK')).rejects.toMatchObject({ code: 'KHATA_REFUND_EXCEEDS_PAID', message: /PKR 250 paid for it and PKR 0 already refunded, so at most PKR 250/ });
    await ret(2, 'BANK');
    // After that refund only 50 remains refundable as money; a retry of the same refund is refused.
    await expect(ret(2, 'BANK')).rejects.toMatchObject({ code: 'KHATA_REFUND_EXCEEDS_PAID', message: /PKR 250 paid for it and PKR 200 already refunded, so at most PKR 50/ });
    expect(await returns()).toBe(2);
    await assertBooks(S.db, s.tenantId);
  });
});
