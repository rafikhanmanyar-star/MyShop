/**
 * WP-17b part of the release preflight (scripts/wp17/preflight-sales.ts), T37. One shop with every predictable
 * sale and return refusal class; each prediction (code and message) equals the engine's own preview of Reverse in
 * Simple, the only edition where these corrections run. Every tenant already in the database is cross-checked
 * too (the 17b sales fixture on the seeded copies). The preflight writes nothing. Throwaway PostgreSQL only.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { correct, counts, createShop, dropShop, purchase, services, Shop, user } from './kit.js';
import { returnLines, sellLines, legacySplitKhataSale } from './saleKit.js';
import { runPreflight, toMarkdown, type PreflightReport } from '../../../scripts/wp17/preflight-lib.js';

const url = process.env.TEST_DATABASE_URL;
const TEST_SHOP = /^wp17[a-z0-9-]*-\d{13}-[a-z0-9]{5}$/;

describe.skipIf(!url)('release preflight: sales and returns (real PostgreSQL)', () => {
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

  /** Engine preview of Reverse for every sale and return; code and message must equal the prediction. */
  async function crossCheck(report: PreflightReport, tenantId: string, owner: { userId: string; role: string; terminalId: null; remoteAddress: string }) {
    const t = report.tenants.find((x) => x.tenantId === tenantId)!;
    const predicted = new Map<string, { code: string; text: string }>();
    for (const f of [...t.refused, ...t.elsewhere]) predicted.set(`${f.kind}:${f.id}`, f);
    const docs: [string, string][] = [];
    for (const r of await S.db.query(`SELECT id FROM shop_sales WHERE tenant_id = $1 AND correction_status IS NULL AND reverses_id IS NULL`, [tenantId])) docs.push(['sale', r.id]);
    for (const r of await S.db.query(`SELECT id FROM shop_sales_returns WHERE tenant_id = $1 AND correction_status IS NULL AND reverses_id IS NULL`, [tenantId])) docs.push(['sales_return', r.id]);
    const rows: string[] = [];
    for (const [kind, id] of docs) {
      const p = await S.engine.previewCorrection(tenantId, owner, { entity: kind, id, action: 'reverse', cashSource: { safe: true, note: 'preflight preview (no drawer chosen)' } });
      // SHIFT_AMBIGUOUS depends on the moment (which shifts are open), not the record; it is not predicted.
      const engine = p.blocking[0]?.code === 'SHIFT_AMBIGUOUS' ? 'OK' : p.blocking[0]?.code ?? 'OK';
      const pre = predicted.get(`${kind}:${id}`);
      rows.push(`${kind}:${id} engine=${engine} preflight=${pre?.code ?? 'OK'}`);
      expect(pre?.code ?? 'OK', `${kind} ${id}: engine says ${engine} (${p.blocking[0]?.text ?? ''})`).toBe(engine);
      if (engine !== 'OK') expect(pre!.text).toBe(p.blocking[0].text);
    }
    return rows;
  }

  it('T37: one shop with every predictable sale and return refusal class — each prediction equals the engine preview, word for word; nothing is written', async () => {
    const s = await createShop(S.db, 'wp17b-preflight');
    shops.push(s);
    const P = async (name: string, qty = 20) => {
      const id = await s.product(name, 100);
      await purchase(S.procurement, s, [{ productId: id, qty, cost: 100 }]);
      return id;
    };
    const rice = await P('Rice');
    // Sales.
    await sellLines(S.shop, s, [[rice, 1, 150]]); // correctable
    const legacy = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(`UPDATE shop_sales SET sign_exempt_legacy = TRUE WHERE id = $1`, [legacy]);
    const withRet = await sellLines(S.shop, s, [[rice, 2, 150]]);
    const okReturn = await returnLines(S.returns, S.db, s, withRet, 'CASH', [[rice, 1]], 'PARTIAL'); // correctable return
    const voided = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(`UPDATE shop_sales SET status = 'Refunded' WHERE id = $1`, [voided]);
    const voice = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(
      `WITH c AS (INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES (gen_random_uuid()::text, $1, 'Voice buyer', '03000000017', 'MOBILE') RETURNING id),
            mc AS (INSERT INTO mobile_customers (id, tenant_id, phone) SELECT id, $1, '03000000017' FROM c RETURNING id)
       INSERT INTO voice_orders (tenant_id, order_number, customer_id, status, order_source, created_invoice_id, created_at, updated_at)
       SELECT $1, 'VO-17B', mc.id, 'invoiced', 'voice', $2, NOW(), NOW() FROM mc`,
      [s.tenantId, voice]
    );
    await legacySplitKhataSale(S.shop, S.db, s, rice); // a pre-F16 split sale (new ones are refused)
    const noJournal = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(`UPDATE journal_entries SET source_id = 'gone' WHERE source_id = $1`, [noJournal]);
    const badJournal = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(`UPDATE ledger_entries SET debit = CASE WHEN debit > 0 THEN debit + 5 ELSE 0 END, credit = CASE WHEN credit > 0 THEN credit + 5 ELSE 0 END
                      WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE source_id = $1)`, [badJournal]);
    const sugar = await s.product('Sugar', 100);
    const billA = await purchase(S.procurement, s, [{ productId: sugar, qty: 10, cost: 100 }]);
    await sellLines(S.shop, s, [[sugar, 2, 150]]); // units from bill A
    await purchase(S.procurement, s, [{ productId: sugar, qty: 10, cost: 110 }]);
    await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'reverse'); // → SALE_BATCH_REVERSED
    const noStock = await sellLines(S.shop, s, [[rice, 1, 150]]);
    await S.db.query(`DELETE FROM sale_batch_allocations WHERE sale_item_id IN (SELECT id FROM shop_sale_items WHERE sale_id = $1)`, [noStock]);
    await S.db.query(`UPDATE shop_inventory_movements SET reference_id = 'gone' WHERE reference_id = $1`, [noStock]);
    const tea = await P('Tea', 5);
    const full = await sellLines(S.shop, s, [[tea, 2, 150]]);
    await S.db.query(`UPDATE inventory_batches SET quantity_remaining = quantity_received WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, tea]); // stock edited by hand
    const ambiguous = await sellLines(S.shop, s, [[rice, 1, 150]], { pay: [{ method: 'Bank', amount: 150, bankAccountId: s.bankId }] });
    const bankChart = (await S.db.query(`SELECT chart_account_id FROM shop_bank_accounts WHERE id = $1`, [s.bankId]))[0].chart_account_id;
    await S.db.query(`UPDATE shop_sales SET payment_details = $2 WHERE id = $1`, [ambiguous, JSON.stringify([{ method: 'Bank', amount: 150, chartAccountId: bankChart }])]);
    await S.db.query(`INSERT INTO shop_bank_accounts (tenant_id, name, account_type, is_active, balance, chart_account_id) VALUES ($1, 'MCB', 'Bank', TRUE, 0, $2)`, [s.tenantId, bankChart]);

    // Returns.
    const oil = await P('Oil', 3);
    const oilSale = await sellLines(S.shop, s, [[oil, 3, 150]]);
    await returnLines(S.returns, S.db, s, oilSale, 'CASH', [[oil, 2]], 'PARTIAL');
    await sellLines(S.shop, s, [[oil, 2, 150]]); // returned units sold again, no other stock → CONSUMED_NOT_COVERED
    const milk = await P('Milk');
    const khataSale = await sellLines(S.shop, s, [[milk, 4, 150]], { customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 600 }], paymentMethod: 'Khata / Credit' });
    // 150 paid for it (by bank), so its cash refund of one unit is within what was paid (UAT F15).
    const khataDebit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND order_id = $2 AND type = 'debit'`, [s.tenantId, khataSale]))[0].id;
    await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 150, bankAccountId: s.bankId, applyToLedgerId: khataDebit, userId: s.owner, userRole: 'admin' });
    const twice = await returnLines(S.returns, S.db, s, khataSale, 'CASH', [[milk, 1]], 'PARTIAL');
    const twiceNo = (await S.db.query(`SELECT return_number FROM shop_sales_returns WHERE id = $1`, [twice]))[0].return_number;
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note) VALUES ($1, $2, $3, 'credit', 150, $4)`, [s.tenantId, s.customerId, khataSale, `Return ${twiceNo}`]);
    const r3 = await sellLines(S.shop, s, [[rice, 4, 150]]);
    const retNoJournal = await returnLines(S.returns, S.db, s, r3, 'CASH', [[rice, 1]], 'PARTIAL');
    await S.db.query(`UPDATE journal_entries SET source_id = 'gone' WHERE source_id = $1`, [retNoJournal]);
    const retBadJournal = await returnLines(S.returns, S.db, s, r3, 'CASH', [[rice, 1]], 'PARTIAL');
    await S.db.query(`UPDATE ledger_entries SET debit = CASE WHEN debit > 0 THEN debit + 5 ELSE 0 END, credit = CASE WHEN credit > 0 THEN credit + 5 ELSE 0 END
                      WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE source_id = $1)`, [retBadJournal]);
    const retNoBatch = await returnLines(S.returns, S.db, s, r3, 'CASH', [[rice, 1]], 'PARTIAL');
    await S.db.query(`UPDATE inventory_batches SET batch_no = 'moved' WHERE tenant_id = $1 AND batch_no = $2`, [s.tenantId, `RET-${retNoBatch.slice(0, 8)}`]);
    const salt = await P('Salt', 4);
    const saltSale = await sellLines(S.shop, s, [[salt, 4, 150]]);
    await returnLines(S.returns, S.db, s, saltSale, 'CASH', [[salt, 2]], 'PARTIAL');
    await S.db.query(`UPDATE shop_inventory SET quantity_on_hand = 1 WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, salt]); // on-hand edited by hand
    const ghee = await P('Ghee');
    const corrSale = await sellLines(S.shop, s, [[ghee, 2, 150]]);
    await returnLines(S.returns, S.db, s, corrSale, 'CASH', [[ghee, 1]], 'PARTIAL');
    await S.db.query(`UPDATE shop_sales SET correction_status = 'corrected' WHERE id = $1`, [corrSale]); // → SALE_REVERSED on its return

    const c0 = await counts(S.db, s.tenantId);
    const report = await preflight(s.tenantId);
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
    const t = report.tenants[0];
    const byKind = (kind: string, list: typeof t.refused) =>
      Object.fromEntries(Object.entries(list.filter((f) => f.kind === kind).reduce((a: Record<string, number>, f) => ({ ...a, [f.code]: (a[f.code] ?? 0) + 1 }), {})).sort());
    expect(byKind('sale', t.refused)).toEqual({
      BANK_ACCOUNT_AMBIGUOUS: 1,
      BATCH_MISMATCH: 1,
      JOURNAL_MISMATCH: 1,
      LEGACY_VALUES: 1,
      NOT_POSTED: 1,
      NO_JOURNAL: 1,
      NO_STOCK_RECORD: 1,
      SALE_BATCH_REVERSED: 1,
      SPLIT_KHATA_LEGACY: 1,
    });
    // SALE_HAS_RETURNS: the Rice sale with a return and the four sales whose returns are the return cases below (the Ghee sale is marked corrected).
    expect(byKind('sale', t.elsewhere)).toEqual({ SALE_HAS_RETURNS: 5, VOICE_ORDER_LINKED: 1 });
    expect(byKind('sales_return', t.refused)).toEqual({
      CONSUMED_NOT_COVERED: 1,
      JOURNAL_MISMATCH: 1,
      NO_BATCH: 1,
      NO_JOURNAL: 1,
      ON_HAND_NEGATIVE: 1,
      RETURN_KHATA_MISMATCH: 1,
      SALE_REVERSED: 1,
    });
    expect(t.refused.find((f) => f.code === 'BATCH_MISMATCH')!.id).toBe(full);
    expect(t.refused.find((f) => f.code === 'RETURN_KHATA_MISMATCH')!.id).toBe(twice);
    expect(t.refused.some((f) => f.id === okReturn)).toBe(false);

    const rows = await crossCheck(report, s.tenantId, user(s, 'owner'));
    expect(rows.length).toBe(25); // 17 sales (the Ghee sale is marked corrected) and 8 returns
    const md = toMarkdown(report);
    expect(md).toContain('| sale |');
    expect(md).toContain('### RETURN_KHATA_MISMATCH');
    expect(md).toContain('COUNTER_IDENTITY_REQUIRED');
    expect(await counts(S.db, s.tenantId)).toEqual(c0); // the previews roll back too
  });

  it('T37b: every tenant already in the database (the 17b sales fixture on the seeded copies) — predictions equal the engine', async () => {
    const all = await S.db.query(`SELECT id FROM tenants ORDER BY id`);
    const existing = all.map((r: any) => r.id as string).filter((id: string) => !TEST_SHOP.test(id));
    for (const tenantId of existing) {
      const admin = (await S.db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'admin' AND is_active IS NOT FALSE ORDER BY id LIMIT 1`, [tenantId]))[0];
      if (!admin) continue;
      const report = await preflight(tenantId);
      await crossCheck(report, tenantId, { userId: admin.id, role: 'admin', terminalId: null, remoteAddress: '127.0.0.1' });
    }
  });
});
