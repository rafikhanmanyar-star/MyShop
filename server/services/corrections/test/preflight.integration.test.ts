import {mapSyntheticExpenses} from './kit.js';
/**
 * The release preflight (scripts/wp17/preflight-lib.ts) predicts, without writing, what the engine will refuse.
 * Every prediction is compared with the engine's own preview of Reverse for the same record: one shop built with
 * each refusal class, and every tenant already in the database (the older-records fixture on the legacy copy).
 * Throwaway PostgreSQL only.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { counts, createShop, dropShop, purchase, sell, services, Shop, user } from './kit.js';
import { runPreflight, toMarkdown, type PreflightReport } from '../../../scripts/wp17/preflight-lib.js';

const url = process.env.TEST_DATABASE_URL;
// Test shops of this and the 17b files (another file may be building one while this runs).
const TEST_SHOP = /^wp17[a-z0-9-]*-\d{13}-[a-z0-9]{5}$/;

describe.skipIf(!url)('release preflight (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  /** Runs the preflight exactly as the CLI does: one READ ONLY transaction, rolled back. */
  async function preflight(tenantId?: string): Promise<PreflightReport> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const r = await runPreflight(async (sql, p = []) => (await c.query(sql, p as any[])).rows, { tenantId, target: 'test', readOnly: true });
      await c.query('ROLLBACK');
      return r;
    } finally {
      await c.end();
    }
  }

  /** Engine preview of Reverse for every record of the tenant; compared with the preflight's prediction. */
  async function crossCheck(report: PreflightReport, tenantId: string, owner: { userId: string; role: string; terminalId: null }) {
    const t = report.tenants.find((x) => x.tenantId === tenantId)!;
    const predicted = new Map<string, string>();
    for (const f of [...t.refused, ...t.elsewhere]) for (const id of f.rowIds ?? [f.id]) predicted.set(`${f.kind}:${id}`, f.code);
    const docs: [string, string][] = [];
    const add = async (kind: string, sql: string) => {
      for (const r of await S.db.query(sql, [tenantId])) docs.push([kind, r.id]);
    };
    await add('purchase_bill', `SELECT id FROM purchase_bills WHERE tenant_id = $1 AND is_posted = TRUE AND correction_status IS NULL AND reverses_id IS NULL`);
    await add('supplier_payment', `SELECT id FROM supplier_payments WHERE tenant_id = $1 AND correction_status IS NULL AND reverses_id IS NULL`);
    await add('expense', `SELECT id FROM expenses WHERE tenant_id = $1 AND correction_status IS NULL AND reverses_id IS NULL`);
    await add('khata_payment', `SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'credit' AND correction_status IS NULL AND reverses_id IS NULL`);
    await add('khata_entry', `SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit' AND correction_status IS NULL AND reverses_id IS NULL`);
    const rows: string[] = [];
    for (const [kind, id] of docs) {
      const p = await S.engine.previewCorrection(tenantId, owner, { entity: kind, id, action: 'reverse', cashSource: { safe: true, note: 'preflight preview (no drawer chosen)' } });
      const engine = p.blocking[0]?.code ?? 'OK';
      const pre = predicted.get(`${kind}:${id}`) ?? 'OK';
      rows.push(`${kind}:${id} engine=${engine} preflight=${pre}`);
      expect(pre, `${kind} ${id}: engine says ${engine} (${p.blocking[0]?.text ?? ''})`).toBe(engine);
      if (engine !== 'OK' && t.refused.some((f) => f.code === engine)) {
        const f = [...t.refused].find((x) => (x.rowIds ?? [x.id]).includes(id))!;
        expect(f.text).toBe(p.blocking[0].text); // the same message the dialog would show
      }
    }
    return rows;
  }

  it('T32: one shop with every predictable refusal class — each prediction equals the engine preview; nothing is written', async () => {
    const s = await createShop(S.db, 'wp17-preflight');
    shops.push(s);
    const P = async (name: string) => s.product(name, 100);
    // Correctable bill, and a bill whose sold units cannot be covered.
    const ok = await P('Rice');
    await purchase(S.procurement, s, [{ productId: ok, qty: 5, cost: 100 }]);
    const tea = await P('Tea');
    const short = await purchase(S.procurement, s, [{ productId: tea, qty: 10, cost: 100 }]);
    await sell(S.shop, s, tea, 6);
    // Stock record changed by hand: batch mismatch; batch detached: no batch.
    const oil = await P('Oil');
    const mism = await purchase(S.procurement, s, [{ productId: oil, qty: 4, cost: 100 }]);
    await S.db.query(`UPDATE inventory_batches SET cost_price = 90 WHERE purchase_bill_id = $1`, [mism]);
    const salt = await P('Salt');
    const nob = await purchase(S.procurement, s, [{ productId: salt, qty: 3, cost: 100 }]);
    await S.db.query(`UPDATE inventory_batches SET purchase_bill_id = NULL WHERE purchase_bill_id = $1`, [nob]);
    // Journal edited by hand (still balanced): journal mismatch; journal re-pointed: no journal.
    const ghee = await P('Ghee');
    const jm = await purchase(S.procurement, s, [{ productId: ghee, qty: 2, cost: 100 }]);
    await S.db.query(`UPDATE ledger_entries SET debit = debit + 5, credit = credit + CASE WHEN credit > 0 THEN 5 ELSE 0 END
                      WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE source_id = $1)`, [jm]);
    const soap = await P('Soap');
    const nj = await purchase(S.procurement, s, [{ productId: soap, qty: 2, cost: 100 }]);
    await S.db.query(`UPDATE journal_entries SET source_id = 'gone' WHERE source_id = $1`, [nj]);
    // Reserved for open orders.
    const milk = await P('Milk');
    await purchase(S.procurement, s, [{ productId: milk, qty: 4, cost: 100 }]);
    await S.db.query(`UPDATE shop_inventory SET quantity_reserved = 3 WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, milk]);
    // Payments: a correct one, a legacy negative one, one whose paying account cannot be identified.
    await S.procurement.recordSupplierPayment(s.tenantId, { supplierId: s.vendorId, amount: 50, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-25', allocations: [] });
    await S.db.query(`INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, payment_date, reference, sign_exempt_legacy) VALUES ($1, $2, -5, 'Cash', '2026-09-25', 'ADJ-1', TRUE)`, [s.tenantId, s.vendorId]);
    const amb = await S.procurement.recordSupplierPayment(s.tenantId, { supplierId: s.vendorId, amount: 70, paymentMethod: 'Bank', bankAccountId: s.bankId, paymentDate: '2026-09-25', allocations: [] });
    await S.db.query(`UPDATE supplier_payments SET balance_account_id = NULL, bank_account_id = NULL WHERE id = $1`, [amb]);
    const bankChart = (await S.db.query(`SELECT chart_account_id FROM shop_bank_accounts WHERE id = $1`, [s.bankId]))[0].chart_account_id;
    await S.db.query(`INSERT INTO shop_bank_accounts (tenant_id, name, account_type, is_active, balance, chart_account_id) VALUES ($1, 'MCB', 'Bank', TRUE, 0, $2)`, [s.tenantId, bankChart]);
    // Expenses: correct, journal unlinked, journal changed.
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' LIMIT 1`, [s.tenantId]))[0].id;
    await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 100, paymentAccountId: s.cashId });
    const e2 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 200, paymentAccountId: s.cashId });
    await S.db.query(`UPDATE expenses SET journal_entry_id = NULL WHERE id = $1`, [e2.id]);
    const e3 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 300, paymentAccountId: s.cashId });
    await S.db.query(`UPDATE expenses SET amount = 310 WHERE id = $1`, [e3.id]);
    // Khata: a khata sale (corrected through the sale), a correct payment, one edited by hand.
    const biscuits = await P('Biscuits');
    await purchase(S.procurement, s, [{ productId: biscuits, qty: 20, cost: 100 }]);
    await sell(S.shop, s, biscuits, 4, 150, 'Khata', s.customerId);
    await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 100, bankAccountId: s.cashId });
    const k2 = await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 120, bankAccountId: s.cashId });
    await S.db.query(`UPDATE khata_ledger SET amount = 125 WHERE id = $1 OR payment_group_id = $1`, [k2]);

    const c0 = await counts(S.db, s.tenantId);
    const report = await preflight(s.tenantId);
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
    expect(report.schema).toBe('after 091');
    expect(report.readOnly).toBe(true);
    const t = report.tenants[0];
    expect(Object.fromEntries(Object.entries(report.totals.refused).sort())).toEqual({
      BANK_ACCOUNT_AMBIGUOUS: 1,
      BATCH_MISMATCH: 1,
      CONSUMED_NOT_COVERED: 2, // Tea, and the Biscuits bill (4 sold on khata, no other stock)
      JOURNAL_MISMATCH: 3,
      LEGACY_VALUES: 1,
      NO_BATCH: 1,
      NO_JOURNAL: 2,
      RESERVED: 1,
    });
    expect(report.totals.elsewhere).toEqual({ SALE_DEBIT: 1 });
    expect(t.refused.filter((f) => f.code === 'CONSUMED_NOT_COVERED').map((f) => f.id)).toContain(short);
    expect(t.refused.find((f) => f.code === 'BATCH_MISMATCH')!.id).toBe(mism);
    expect(t.refused.find((f) => f.code === 'NO_BATCH')!.id).toBe(nob);
    expect(t.legacyRoutes['system journal: edit, delete']).toBeGreaterThan(0);

    const rows = await crossCheck(report, s.tenantId, user(s, 'owner'));
    expect(rows.length).toBeGreaterThanOrEqual(17);
    const md = toMarkdown(report);
    expect(md).toContain('| CONSUMED_NOT_COVERED | 2 |');
    expect(md).toContain(short);
    expect(await counts(S.db, s.tenantId)).toEqual(c0); // previews roll back too
  });

  it('T32b: every tenant already in the database (older-records fixture on the legacy copy) — predictions equal the engine', async () => {
    const all = await S.db.query(`SELECT id FROM tenants ORDER BY id`);
    const existing = all.map((r: any) => r.id as string).filter((id: string) => !TEST_SHOP.test(id));
    for (const tenantId of existing) {
      const admin = (await S.db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'admin' ORDER BY id LIMIT 1`, [tenantId]))[0];
      if (!admin) continue;
      const report = await preflight(tenantId);
      await crossCheck(report, tenantId, { userId: admin.id, role: 'admin', terminalId: null });
    }
  });

  it('the preflight cannot write: a write inside its transaction is refused by PostgreSQL', async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await expect(c.query(`UPDATE tenants SET name = name WHERE id = 'x'`)).rejects.toThrow(/read-only transaction/);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});
