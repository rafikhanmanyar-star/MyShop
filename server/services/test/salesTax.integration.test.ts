/**
 * Owner decision WP-08-Q6 — sales tax (real PostgreSQL). Off unless the shop registers; tax-exclusive and
 * tax-inclusive prices; mixed rates and discounts; the ledger splits Retail Sales (net) and Sales Tax Payable (tax);
 * payment = net + tax; partial returns give back exactly each line's tax; a reversed sale gives its tax back; a retry
 * is the same sale; the upgrade keeps the customer price of a shop that charged tax on top before.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, purchase, services, Shop } from '../corrections/test/kit.js';
import { ensureOpenShift } from '../corrections/test/saleKit.js';
import { round2, taxTotals, type SalesTaxPolicy } from '../../shared/salesTax.js';

const url = process.env.TEST_DATABASE_URL;
const here = path.dirname(fileURLToPath(import.meta.url));

describe.skipIf(!url)('WP-08-Q6 sales tax (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'cloud'; // no day/shift gate in the service calls below; the tax rule is the same everywhere
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  let seq = 0;
  async function shop(prefix: string, policy: SalesTaxPolicy | null) {
    const s = await createShop(S.db, prefix);
    shops.push(s);
    if (policy) {
      await S.db.query(
        `INSERT INTO shop_policies (tenant_id, sales_tax_registered, sales_tax_registration_no, tax_inclusive) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET sales_tax_registered = $2, sales_tax_registration_no = $3, tax_inclusive = $4`,
        [s.tenantId, policy.registered, policy.registered ? 'STRN-1234567' : null, policy.inclusive]
      );
    }
    const tea = await s.product('Tea', 200); // shelf 300
    const milk = await s.product('Milk', 100); // shelf 150
    const salt = await s.product('Salt', 40); // shelf 60
    await S.db.query(`UPDATE shop_products SET tax_rate = 17 WHERE id = $1`, [tea]);
    await S.db.query(`UPDATE shop_products SET tax_rate = 5 WHERE id = $1`, [salt]);
    await purchase(S.procurement, s, [{ productId: tea, qty: 50, cost: 200 }, { productId: milk, qty: 50, cost: 100 }, { productId: salt, qty: 50, cost: 40 }]);
    return { s, tea, milk, salt };
  }
  const rateOf = { tea: 17, milk: 0, salt: 5 };
  /** A sale as the POS builds it from the shared rule. */
  function saleBody(s: Shop, policy: SalesTaxPolicy, lines: { id: string; rate: number; price: number; qty: number; disc?: number }[], extra: Record<string, unknown> = {}) {
    const t = taxTotals(policy, lines.map((l) => ({ unitPrice: l.price, quantity: l.qty, discountAmount: l.disc ?? 0, rate: l.rate })));
    seq += 1;
    return {
      userRole: 'admin', userId: s.owner, saleNumber: `TAX-${Date.now()}-${seq}`, customerId: null,
      subtotal: t.net, taxTotal: t.tax, discountTotal: round2(lines.reduce((a, l) => a + (l.disc ?? 0), 0)), grandTotal: t.gross, totalPaid: t.gross, changeDue: 0,
      paymentMethod: 'Bank', paymentDetails: [{ method: 'Bank', amount: t.gross, bankAccountId: s.bankId }],
      items: lines.map((l, i) => ({ productId: l.id, quantity: l.qty, unitPrice: l.price, taxAmount: t.lines[i].tax, discountAmount: l.disc ?? 0, subtotal: t.lines[i].gross })),
      ...extra,
    };
  }
  const books = async (s: Shop) => ({
    sales: -(await accountNet(S.db, s.tenantId, '41001')),
    tax: -(await accountNet(S.db, s.tenantId, '21104')),
    returns: await accountNet(S.db, s.tenantId, '42001'),
    bank: await accountNet(S.db, s.tenantId, '11102'),
  });

  it('an unregistered shop charges no tax, whatever the item rates; its books are as before', async () => {
    const { s, tea } = await shop('tax-off', null);
    const off = { registered: false, inclusive: false };
    const taxed = saleBody(s, { registered: true, inclusive: false }, [{ id: tea, rate: 17, price: 300, qty: 1 }]);
    await expect(S.shop.createSale(s.tenantId, taxed)).rejects.toMatchObject({ code: 'TAX_NOT_REGISTERED' });
    const b0 = await books(s);
    await S.shop.createSale(s.tenantId, saleBody(s, off, [{ id: tea, rate: 17, price: 300, qty: 2 }]));
    const b1 = await books(s);
    expect(round2(b1.sales - b0.sales)).toBe(600);
    expect(round2(b1.tax - b0.tax)).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  it.each([
    ['prices exclude tax', false],
    ['prices include tax', true],
  ])('registered, %s: mixed rates and a discount; Retail Sales = net, Tax Payable = tax, payment = net + tax; a wrong tax is refused; a retry is the same sale', async (_label, inclusive) => {
    const policy = { registered: true, inclusive: inclusive as boolean };
    const { s, tea, milk, salt } = await shop(inclusive ? 'tax-incl' : 'tax-excl', policy);
    const lines = [
      { id: tea, rate: rateOf.tea, price: 300, qty: 2, disc: 30 },
      { id: milk, rate: rateOf.milk, price: 150, qty: 1 },
      { id: salt, rate: rateOf.salt, price: 60, qty: 3 },
    ];
    const t = taxTotals(policy, lines.map((l) => ({ unitPrice: l.price, quantity: l.qty, discountAmount: l.disc ?? 0, rate: l.rate })));
    expect(t.tax).toBeGreaterThan(0);
    const wrong = saleBody(s, policy, lines);
    wrong.items[0].taxAmount = round2(wrong.items[0].taxAmount + 5);
    wrong.taxTotal = round2(wrong.taxTotal + 5);
    await expect(S.shop.createSale(s.tenantId, wrong)).rejects.toMatchObject({ code: 'TAX_MISMATCH' });
    const b0 = await books(s);
    const body = saleBody(s, policy, lines);
    const sale = await S.shop.createSale(s.tenantId, body);
    const again = await S.shop.createSale(s.tenantId, body).catch((e: any) => e);
    expect(again?.id ?? null, 'a retry of the same sale number is not a second sale').not.toBe('new');
    expect((await S.db.query(`SELECT COUNT(*) AS n FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2`, [s.tenantId, body.saleNumber]))[0].n).toBe('1');
    const b1 = await books(s);
    expect(round2(b1.sales - b0.sales), 'Retail Sales = net').toBe(t.net);
    expect(round2(b1.tax - b0.tax), 'Sales Tax Payable = tax').toBe(t.tax);
    expect(round2(b1.bank - b0.bank), 'payment = net + tax').toBe(round2(t.net + t.tax));
    if (inclusive) expect(t.gross, 'inclusive: the customer pays the shelf prices less the discount').toBe(round2(300 * 2 - 30 + 150 + 60 * 3));
    else expect(t.gross, 'exclusive: tax on top').toBe(round2(t.net + t.tax));

    // Partial return of the tea (1 of 2), then the rest: exact refund and tax, no drift.
    const teaLine = (await S.db.query(`SELECT id, tax_amount, subtotal FROM shop_sale_items WHERE sale_id = $1 AND product_id = $2`, [sale.id, tea]))[0];
    const ret = (qty: number) => S.returns.createReturn(s.tenantId, {
      originalSaleId: sale.id, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId,
      items: [{ saleLineItemId: teaLine.id, quantity: qty }], userId: s.owner, userRole: 'admin',
    });
    const r1 = await ret(1);
    const r2 = await ret(1);
    const rows = await S.db.query(`SELECT total_return_amount, tax_total FROM shop_sales_returns WHERE id = ANY($1::text[]) ORDER BY created_at`, [[r1.id, r2.id]]);
    expect(round2(rows.reduce((a: number, r: any) => a + Number(r.total_return_amount), 0)), 'both parts refund exactly the line').toBe(Number(teaLine.subtotal));
    expect(round2(rows.reduce((a: number, r: any) => a + Number(r.tax_total), 0)), 'both parts give back exactly its tax').toBe(Number(teaLine.tax_amount));
    const b2 = await books(s);
    expect(round2(b1.tax - b2.tax), 'Tax Payable down by the returned tax').toBe(Number(teaLine.tax_amount));
    // The Tax Report agrees with the books: output tax (sales − returns) = the Sales Tax Payable movement.
    const { runReportDataQuery } = await import('../reporting/reportQueryRunner.js');
    const day = new Date().toISOString().slice(0, 10);
    const rep: any = await runReportDataQuery('financial', 'tax-report', { tenantId: s.tenantId, dateFrom: day, dateTo: day, limit: 10, offset: 0 });
    const row = (label: string) => rep.rows.find((r: any[]) => String(r[0]).startsWith(label));
    const [, posTax, , given, output] = row('Sales tax charged');
    expect(posTax).toBeCloseTo(t.tax, 2);
    expect(given).toBeCloseTo(Number(teaLine.tax_amount), 2);
    expect(output).toBeCloseTo(round2(t.tax - Number(teaLine.tax_amount)), 2);
    // Everything here was posted under the release-2 rule: nothing charged before the upgrade; posted = books.
    expect(row('— posted to Sales Tax Payable')[4]).toBeCloseTo(output, 2);
    expect(row('— charged before the upgrade')[4]).toBeCloseTo(0, 2);
    expect(row('Sales Tax Payable movement')[4], 'report output tax = Sales Tax Payable in the books').toBeCloseTo(output, 2);
    expect(row('Difference')[4]).toBeCloseTo(0, 2);
    await assertBooks(S.db, s.tenantId);
  });

  it('a reversed taxed sale gives its tax back (the correction mirrors the journal)', async () => {
    // Sale corrections run in Simple (on this PC); the tax rule is the same in every edition.
    process.env.MYSHOP_EDITION = 'simple';
    const policy = { registered: true, inclusive: false };
    const { s, tea } = await shop('tax-rev', policy);
    await ensureOpenShift(null, s, s.owner);
    const sale = await S.shop.createSale(s.tenantId, saleBody(s, policy, [{ id: tea, rate: 17, price: 300, qty: 1 }]));
    const before = await books(s);
    expect(before.tax).toBe(51);
    const { submitCorrection, previewCorrection } = await import('../corrections/engine.js');
    const user = { userId: s.owner, role: 'admin', terminalId: null, remoteAddress: '127.0.0.1' } as any;
    const pv: any = await previewCorrection(s.tenantId, user, { entity: 'sale', id: sale.id, action: 'reverse', reason: 'Rung up twice' } as any);
    const done: any = await submitCorrection(s.tenantId, user, { entity: 'sale', id: sale.id, action: 'reverse', reason: 'Rung up twice', idempotencyKey: `k-${Date.now()}`, previewHash: pv.previewHash } as any);
    expect(done.blocked ?? null, JSON.stringify(done.blocked)).toBeNull();
    expect((await books(s)).tax).toBeCloseTo(0, 2);
    await assertBooks(S.db, s.tenantId);
    process.env.MYSHOP_EDITION = 'cloud';
  });

  it('upgrade (migration 110): a shop that charged item tax on top keeps the same customer price; others stay untaxed', async () => {
    const taxed = await createShop(S.db, 'tax-upg');
    const plain = await createShop(S.db, 'tax-plain');
    shops.push(taxed, plain);
    const p = await taxed.product('Ghee', 400); // shelf 600
    await S.db.query(`UPDATE shop_products SET tax_rate = 17 WHERE id = $1`, [p]);
    await plain.product('Rice', 100);
    await S.db.query(`DELETE FROM shop_policies WHERE tenant_id = ANY($1::text[])`, [[taxed.tenantId, plain.tenantId]]);
    const sql = fs.readFileSync(path.join(here, '..', '..', 'migrations', '110-sales-tax.sql'), 'utf8');
    await S.db.query(sql);
    const { getTaxSettings } = await import('../salesTaxService.js');
    const t = await getTaxSettings(S.db, taxed.tenantId);
    expect(t).toMatchObject({ registered: true, inclusive: false, needsReview: true });
    expect(await getTaxSettings(S.db, plain.tenantId)).toMatchObject({ registered: false, needsReview: false });
    // Old behaviour (Cloud mobile orders, the old POS screen): price + price × rate. New rule for this shop: the same.
    const old = round2(600 + 600 * 0.17);
    expect(taxTotals(t, [{ unitPrice: 600, quantity: 1, rate: 17 }]).gross).toBe(old);
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'sales_tax_kept_on_upgrade'`, [taxed.tenantId]);
    expect(audit).toHaveLength(1);
  });

  it('the customer app is sent the rate that goes on top (0 when untaxed or tax-inclusive)', async () => {
    const { onTopView } = await import('../../api/middleware/mobileTaxView.js');
    const body = { products: [{ id: 'a', tax_rate: 17 }, { id: 'b', tax_rate: '5', nested: { tax_rate: 12 } }], offers: [{ taxPerBundle: 9 }] };
    expect(onTopView(body, true)).toEqual({ products: [{ id: 'a', tax_rate: 17 }, { id: 'b', tax_rate: 5, nested: { tax_rate: 12 } }], offers: [{ taxPerBundle: 9 }] });
    expect(onTopView(body, false)).toEqual({ products: [{ id: 'a', tax_rate: 0 }, { id: 'b', tax_rate: 0, nested: { tax_rate: 0 } }], offers: [{ taxPerBundle: 0 }] });
  });
});
