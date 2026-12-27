/**
 * WP-17a engine guarantees against a real PostgreSQL migrated to 091 (throwaway database only):
 * idempotency and concurrency, rollback on failure at every step, read-only preview, sign rules,
 * legacy data, tenant isolation and the system-journal lock.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, correct, counts, createShop, dropShop, key, purchase, sell, services, Shop, user } from './kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('corrections engine guarantees (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  const shop = async () => {
    const s = await createShop(S.db, 'wp17-eng');
    shops.push(s);
    return s;
  };
  /** A bill with sold stock, another batch to replace it, and a payment applied: every step of a reversal runs. */
  const richBill = async (s: Shop) => {
    const p = await s.product('Nido 400g', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 90 }]);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100, tax: 50 }], { paid: 'Partial', paidAmount: 700 });
    await sell(S.shop, s, p, 14);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 120 }]);
    return { p, bill };
  };
  const submit = (s: Shop, id: string, k = key(), who: Parameters<typeof user>[1] = 'owner') =>
    S.engine.submitCorrection(s.tenantId, user(s, who), { entity: 'purchase_bill', id, action: 'reverse', reason: 'Duplicate bill entered', idempotencyKey: k });

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    await S.db.query(`DROP FUNCTION IF EXISTS wp17_fail() CASCADE`);
  });

  it('T14: the same request key sent twice at once posts exactly one reversal; both calls get the same result', async () => {
    const s = await shop();
    const { bill } = await richBill(s);
    const k = key();
    const [a, b] = await Promise.all([submit(s, bill, k), submit(s, bill, k)]);
    expect(a.requestId).toBe(b.requestId);
    expect(a.reversal.number).toBe(b.reversal.number);
    const mirrors = await S.db.query(`SELECT id FROM purchase_bills WHERE tenant_id = $1 AND reverses_id = $2`, [s.tenantId, bill]);
    expect(mirrors).toHaveLength(1);
    const again = await submit(s, bill, k);
    expect(again.requestId).toBe(a.requestId);
    await assertBooks(S.db, s.tenantId);
  });

  it('T14: two different requests for the same bill at once — one reverses it, the other is refused', async () => {
    const s = await shop();
    const { bill } = await richBill(s);
    const out = await Promise.allSettled([submit(s, bill), submit(s, bill)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.blocking[0].code).toBe('ALREADY_REVERSED');
    await assertBooks(S.db, s.tenantId);
  });

  it('T15: a reversal cannot be reversed, a reversed entry cannot be edited, and a key cannot be reused for another entry', async () => {
    const s = await shop();
    const { bill } = await richBill(s);
    const k = key();
    const r = await submit(s, bill, k);
    const p1 = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: r.reversal.id, action: 'reverse' });
    expect(p1.blocking[0].code).toBe('IS_REVERSAL');
    const p2 = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), {
      entity: 'purchase_bill', id: bill, action: 'edit', edited: { items: [{ productId: 'x', quantity: 1, unitCost: 1, subtotal: 1 }], subtotal: 1, taxTotal: 0, totalAmount: 1 },
    });
    expect(p2.blocking[0].code).toBe('ALREADY_REVERSED');
    const other = await purchase(S.procurement, s, [{ productId: (await s.product('X')), qty: 1, cost: 10 }]);
    await expect(submit(s, other, k)).rejects.toMatchObject({ code: 'KEY_REUSED' });
  });

  const STEPS: [string, string][] = [
    ['numbering', `CREATE TRIGGER wp17_fail BEFORE INSERT OR UPDATE ON document_counters FOR EACH ROW WHEN (NEW.tenant_id = '%T') EXECUTE FUNCTION wp17_fail()`],
    ['stock (batches)', `CREATE TRIGGER wp17_fail BEFORE UPDATE ON inventory_batches FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.quantity_remaining < OLD.quantity_remaining) EXECUTE FUNCTION wp17_fail()`],
    ['stock movements', `CREATE TRIGGER wp17_fail BEFORE INSERT ON shop_inventory_movements FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.type = 'PurchaseReversal') EXECUTE FUNCTION wp17_fail()`],
    ['payment application', `CREATE TRIGGER wp17_fail BEFORE INSERT ON purchase_bill_payments FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.amount < 0) EXECUTE FUNCTION wp17_fail()`],
    ['GL', `CREATE TRIGGER wp17_fail BEFORE INSERT ON journal_entries FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_journal_id IS NOT NULL) EXECUTE FUNCTION wp17_fail()`],
    ['average cost', `CREATE TRIGGER wp17_fail BEFORE UPDATE ON shop_products FOR EACH ROW WHEN (NEW.tenant_id = '%T') EXECUTE FUNCTION wp17_fail()`],
    ['audit', `CREATE TRIGGER wp17_fail BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.tenant_id = '%T') EXECUTE FUNCTION wp17_fail()`],
    ['request record', `CREATE TRIGGER wp17_fail BEFORE UPDATE ON correction_requests FOR EACH ROW WHEN (NEW.tenant_id = '%T') EXECUTE FUNCTION wp17_fail()`],
  ];

  it.each(STEPS)('T13: a failure at the %s step rolls everything back; the original stays posted and a retry succeeds', async (_step, trigger) => {
    const s = await shop();
    const { bill } = await richBill(s);
    await S.db.query(`CREATE OR REPLACE FUNCTION wp17_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
    const table = /ON (\w+)/.exec(trigger)![1];
    const before = await counts(S.db, s.tenantId);
    const stock0 = await S.db.query(`SELECT id, quantity_remaining FROM inventory_batches WHERE tenant_id = $1 ORDER BY id`, [s.tenantId]);
    await S.db.query(trigger.replace('%T', s.tenantId));
    try {
      await expect(submit(s, bill)).rejects.toThrow(/simulated failure/);
    } finally {
      await S.db.query(`DROP TRIGGER IF EXISTS wp17_fail ON ${table}`);
    }
    expect(await counts(S.db, s.tenantId)).toEqual(before);
    expect(await S.db.query(`SELECT id, quantity_remaining FROM inventory_batches WHERE tenant_id = $1 ORDER BY id`, [s.tenantId])).toEqual(stock0);
    const row = (await S.db.query(`SELECT correction_status, status FROM purchase_bills WHERE id = $1`, [bill]))[0];
    expect(row.correction_status).toBeNull();
    await assertBooks(S.db, s.tenantId);
    const ok = await submit(s, bill);
    expect(ok.status).toBe('applied');
    await assertBooks(S.db, s.tenantId);
  });

  it('T21: preview writes nothing (no rows, no counter values) and a stale preview is refused with the new one', async () => {
    const s = await shop();
    const { p, bill } = await richBill(s);
    const c0 = await counts(S.db, s.tenantId);
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' });
    await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' });
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
    await sell(S.shop, s, p, 2); // stock moves after the preview
    const c1 = await counts(S.db, s.tenantId);
    await expect(
      S.engine.submitCorrection(s.tenantId, user(s, 'owner'), {
        entity: 'purchase_bill', id: bill, action: 'reverse', reason: 'Duplicate bill', idempotencyKey: key(), previewHash: pv.previewHash,
      })
    ).rejects.toMatchObject({ code: 'PREVIEW_CHANGED', previewHash: expect.any(String) });
    expect(await counts(S.db, s.tenantId)).toEqual(c1);
  });

  it('T26: sign rules — ordinary rows stay positive in the API and the database; negatives only on linked reversals', async () => {
    const s = await shop();
    const other = await shop();
    const p = await s.product('Tea', 10);
    await expect(
      S.procurement.createPurchaseBill(s.tenantId, {
        supplierId: s.vendorId, billNumber: 'PB-N', billDate: '2026-09-25', items: [{ productId: p, quantity: 1, unitCost: 10, subtotal: -10, expiryDate: '2099-01-01' }],
        subtotal: -10, taxTotal: 0, totalAmount: -10, paymentStatus: 'Credit',
      })
    ).rejects.toThrow(/must be zero or positive/);
    await expect(
      S.procurement.recordSupplierPayment(s.tenantId, { supplierId: s.vendorId, amount: -5, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-25', allocations: [] })
    ).rejects.toThrow(/greater than 0/);
    await expect(S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: 'x', amount: 10, taxAmount: -1 })).rejects.toThrow(/Tax amount/);
    // Database: an ordinary negative row, and a "reversal" that points nowhere or at another tenant.
    await expect(
      S.db.query(`INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method) VALUES ($1, $2, -5, 'Cash')`, [s.tenantId, s.vendorId])
    ).rejects.toThrow(/ck_supplier_payments_sign/);
    const theirs = await S.db.query(
      `INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method) VALUES ($1, $2, 5, 'Cash') RETURNING id`, [other.tenantId, other.vendorId]
    );
    await expect(
      S.db.query(`INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, reverses_id) VALUES ($1, $2, -5, 'Cash', $3)`, [s.tenantId, s.vendorId, theirs[0].id])
    ).rejects.toThrow(/fk_supplier_payments_reverses/);
    await expect(
      S.db.query(`INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, reverses_id) VALUES ($1, $2, 5, 'Cash', $3)`, [other.tenantId, other.vendorId, theirs[0].id])
    ).rejects.toThrow(/ck_supplier_payments_sign/);
    // A legacy row flagged by the migration stays readable and editable where its page allows it; the engine refuses it.
    const legacy = await S.db.query(
      `INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, sign_exempt_legacy, reference) VALUES ($1, $2, -40, 'Cash', TRUE, 'OLD-1') RETURNING id`,
      [s.tenantId, s.vendorId]
    );
    expect((await S.procurement.getSupplierPayments(s.tenantId)).some((r: any) => r.id === legacy[0].id)).toBe(true);
    await S.db.query(`UPDATE supplier_payments SET notes = 'checked' WHERE id = $1`, [legacy[0].id]);
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'supplier_payment', id: legacy[0].id, action: 'reverse' });
    expect(pv.blocking[0].code).toBe('LEGACY_VALUES');
  });

  it('application code never sets the legacy flag (only migration 091 does)', () => {
    const root = path.resolve(__dirname, '../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) {
          if (!['node_modules', 'dist', 'test', 'migrations'].includes(f.name)) walk(p);
        } else if (/\.ts$/.test(f.name) && !f.name.endsWith('.test.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          if (/sign_exempt_legacy\s*=\s*TRUE|sign_exempt_legacy[^\n]*VALUES/i.test(src)) hits.push(p);
        }
      }
    };
    walk(path.join(root, 'services'));
    walk(path.join(root, 'api'));
    expect(hits).toEqual([]);
  });

  it('T20: a bill whose journal an older edit changed is refused ("cannot be corrected automatically"); nothing written', async () => {
    const s = await shop();
    const p = await s.product('Rice', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 5, cost: 100 }]);
    const inv = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND code = '11301'`, [s.tenantId]))[0].id;
    const ap = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND code = '21101'`, [s.tenantId]))[0].id;
    const j = await S.db.query(
      `INSERT INTO journal_entries (tenant_id, date, reference, source_module, source_id, status) VALUES ($1, NOW(), 'Reversal-old', 'Purchases', $2, 'Posted') RETURNING id`,
      [s.tenantId, bill]
    );
    await S.db.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, 100), ($1, $2, $4, 100, 0)`, [
      s.tenantId, j[0].id, inv, ap,
    ]);
    const c0 = await counts(S.db, s.tenantId);
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' });
    expect(pv.blocking[0].code).toBe('JOURNAL_MISMATCH');
    expect(pv.blocking[0].text).toMatch(/cannot be corrected automatically/);
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
  });

  it('T18: a user of another shop cannot preview or correct this shop\'s entries', async () => {
    const a = await shop();
    const b = await shop();
    const { bill } = await richBill(a);
    await expect(
      S.engine.previewCorrection(b.tenantId, user(b, 'owner'), { entity: 'purchase_bill', id: bill, action: 'reverse' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(submit(b, bill)).rejects.toMatchObject({ statusCode: 404 });
    expect((await S.db.query(`SELECT correction_status FROM purchase_bills WHERE id = $1`, [bill]))[0].correction_status).toBeNull();
  });

  it('T28: system journals are read-only in Accounting; a manual journal is not locked (posting and editing: T30)', async () => {
    const s = await shop();
    const p = await s.product('Oil', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 2, cost: 100 }]);
    const j = (await S.db.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_id = $2`, [s.tenantId, bill]))[0].id;
    await expect(S.accounting.deleteJournalEntry(s.tenantId, j)).rejects.toMatchObject({ code: 'USE_CORRECTIONS' });
    await expect(S.accounting.updateJournalEntry(s.tenantId, j, { date: '2026-09-25', reference: 'x', description: 'x', lines: [] })).rejects.toMatchObject({
      code: 'USE_CORRECTIONS',
    });
    // Only the lock is checked here; manualJournal.integration.test.ts (T30) posts, edits and deletes one.
    const mj = await S.db.query(
      `INSERT INTO journal_entries (tenant_id, date, reference, source_module, status) VALUES ($1, NOW(), 'MJ-1', 'Manual', 'Posted') RETURNING id`,
      [s.tenantId]
    );
    await expect(S.accounting.deleteJournalEntry(s.tenantId, mj[0].id)).resolves.toEqual({ success: true });
  });
});
