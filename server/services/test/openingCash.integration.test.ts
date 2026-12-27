import {mapSyntheticExpenses} from '../corrections/test/kit.js';
/**
 * Opening cash in the books (owner direction 2026-09-29), real PostgreSQL over HTTP (Simple's day routes and the shop
 * routes). The counted float of each day is never journaled. Instead:
 *  1. a new shop records its opening cash once (Dr Cash on Hand / Dr Cash in Safe, Cr Opening Balance Equity 31005),
 *     refused a second time and refused once any cash has been posted;
 *  2. an existing shop (whose Cash on Hand reads low because its float was never posted) previews a reconciliation to
 *     the owner's count — nothing posted by the preview — and posts it only on confirming that exact preview with a
 *     reason; a stale preview, an open drawer, a cashier or an accountant are refused. The closed Z-slip and every
 *     earlier journal line stay byte-for-byte unchanged.
 * With OPENING_OUT=<file>, the before/after figures are written as JSON for reports/OPENING-CASH-PROPOSAL.md.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, purchase, services, Shop } from '../corrections/test/kit.js';
import { terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Opening cash: one-time opening balance and owner-reviewed reconciliation (real PostgreSQL, over HTTP)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  let edition: string | undefined;
  const shops: Shop[] = [];
  const out: Record<string, unknown> = {};
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  type Who = keyof typeof roleOf;
  const call = async (s: Shop, who: Who, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(method === 'POST' ? { 'Idempotency-Key': `oc-${randomUUID()}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const n = (v: unknown) => Math.round(Number(v) * 100) / 100;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    (await import('../openingCashService.js')).setReconciliationBackupRunner(async () => ({ filename: 'myshop_test_before_reconciliation.dump' }));
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'u', role: req.userRole };
      next();
    });
    app.use('/api/shop/day', (await import('../../api/routes/day.js')).default);
    app.use('/api/shop/expenses', (await import('../../api/routes/expenses.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
    if (process.env.OPENING_OUT) fs.writeFileSync(process.env.OPENING_OUT, JSON.stringify(out, null, 2));
  });

  const gl = async (s: Shop) => ({
    cashOnHand: await accountNet(S.db, s.tenantId, '11101'),
    cashInSafe: await accountNet(S.db, s.tenantId, '11106'),
    openingEquity: await accountNet(S.db, s.tenantId, '31005'),
    overage: await accountNet(S.db, s.tenantId, '71004'),
    shortage: await accountNet(S.db, s.tenantId, '81006'),
  });
  const storedCash = async (s: Shop) => n((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance);
  const history = async (s: Shop) =>
    (await S.db.query(
      `SELECT md5(COALESCE(string_agg(le.id || ':' || le.journal_entry_id || ':' || le.account_id || ':' || le.debit || ':' || le.credit || ':' || je.date || ':' || je.status, '|' ORDER BY le.id), '')) AS h, COUNT(*) AS n
       FROM ledger_entries le JOIN journal_entries je ON je.id = le.journal_entry_id WHERE le.tenant_id = $1`,
      [s.tenantId]
    ))[0];
  const historyOf = async (s: Shop, ids: string[]) =>
    (await S.db.query(
      `SELECT md5(COALESCE(string_agg(le.id || ':' || le.journal_entry_id || ':' || le.account_id || ':' || le.debit || ':' || le.credit || ':' || je.date || ':' || je.status, '|' ORDER BY le.id), '')) AS h
       FROM ledger_entries le JOIN journal_entries je ON je.id = le.journal_entry_id WHERE le.tenant_id = $1 AND le.id = ANY($2::text[])`,
      [s.tenantId, ids]
    ))[0].h;

  it('a new shop: the opening balance is posted once, against Opening Balance Equity; the daily float is not journaled', async () => {
    const s = await createShop(S.db, 'oc-new');
    shops.push(s);
    await terminal(S.db, s);
    const st = (await call(s, 'owner', 'GET', '/cash/books')).body;
    expect(st).toMatchObject({ openingBalance: { recorded: false }, openingBalanceAvailable: true, cashLinesPosted: 0 });
    expect((await call(s, 'accountant', 'GET', '/cash/books')).status).toBe(200);
    expect((await call(s, 'cashier', 'GET', '/cash/books')).status).toBe(403);
    expect((await call(s, 'cashier', 'POST', '/cash/opening-balance', { drawer: 5000, safe: 20000 })).status).toBe(403);
    expect((await call(s, 'accountant', 'POST', '/cash/opening-balance', { drawer: 5000, safe: 20000 })).status).toBe(403);
    expect((await call(s, 'owner', 'POST', '/cash/opening-balance', { drawer: -1 })).body.code).toBe('CASH_AMOUNT_INVALID');
    expect((await call(s, 'owner', 'POST', '/cash/opening-balance', { drawer: 0, safe: 0 })).body.code).toBe('CASH_AMOUNT_INVALID');

    const before = { gl: await gl(s), storedCash: await storedCash(s) };
    const r = await call(s, 'owner', 'POST', '/cash/opening-balance', { drawer: 5000, safe: 20000, note: 'Cash at the start of trading' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.lines.map((l: any) => `${l.code} Dr ${l.debit} Cr ${l.credit}`)).toEqual(['11101 Dr 5000 Cr 0', '11106 Dr 20000 Cr 0', '31005 Dr 0 Cr 25000']);
    const after = { gl: await gl(s), storedCash: await storedCash(s) };
    expect(after.gl).toMatchObject({ cashOnHand: 5000, cashInSafe: 20000, openingEquity: -25000 });
    expect(n(after.storedCash - before.storedCash)).toBe(5000); // the drawer account's stored balance follows its ledger
    await assertBooks(S.db, s.tenantId);
    const je = (await S.db.query(`SELECT source_module, reference FROM journal_entries WHERE id = $1`, [r.body.openingBalance.journalEntryId]))[0];
    expect(je).toMatchObject({ source_module: 'CashOpening', reference: 'CASH-OPENING' });
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'cash'`, [s.tenantId]);
    expect(audit.map((a: any) => a.action)).toEqual(['cash_opening_balance_recorded']);

    // Once only.
    expect(await call(s, 'owner', 'POST', '/cash/opening-balance', { drawer: 1, safe: 0 })).toMatchObject({ status: 409, body: { code: 'OPENING_BALANCE_RECORDED' } });
    // Opening the day with the counted float posts nothing to the books; the drawer's cash was already there.
    const d = await call(s, 'owner', 'POST', '/day/open', { openingCash: 5000 });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(await gl(s)).toEqual(after.gl);
    out.newShop = { before, after, lines: r.body.lines };
  });

  it('an existing shop: preview posts nothing; confirm posts the difference only; the closed Z and every earlier line are unchanged', async () => {
    const s = await createShop(S.db, 'oc-old');
    shops.push(s);
    await terminal(S.db, s);
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    await mapSyntheticExpenses(S,s.tenantId);
    const heads = (await call(s, 'owner', 'GET', '/expenses/categories')).body;
    const head = (Array.isArray(heads) ? heads : [])[0]?.accountId;
    // A day as before this release: 1,000 float counted (never posted), cash sale 500, cash expense 100, 1,400 counted.
    const day = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 1000 })).body.day;
    const sold = await call(s, 'owner', 'POST', '/sales', {
      saleNumber: `OC-${Date.now()}`, subtotal: 500, taxTotal: 0, discountTotal: 0, grandTotal: 500, totalPaid: 500, changeDue: 0,
      paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount: 500, bankAccountId: s.cashId }],
      items: [{ productId: p, quantity: 5, unitPrice: 100, taxAmount: 0, discountAmount: 0, subtotal: 500 }],
    });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect((await call(s, 'owner', 'POST', '/expenses', { expenseDate: new Date().toISOString().slice(0, 10), accountId: head, amount: 100, paymentAccountId: s.cashId, paymentMethod: 'CASH', description: 'Bags' })).status).toBe(201);
    expect((await call(s, 'owner', 'POST', '/day/close', { countedCash: 1400 })).status).toBe(200);
    // Some cash the owner keeps in the safe, never recorded in the books.
    const zMd5 = async () => (await S.db.query(`SELECT md5(z_snapshot::text) AS z FROM cashier_shifts WHERE id = $1`, [day.id]))[0].z;
    const z0 = await zMd5();
    const glBefore = await gl(s);
    expect(glBefore.cashOnHand).toBe(400); // the books miss the 1,000 float: why Cash on Hand reads low (or negative)
    const h0 = await history(s);
    const ids0 = (await S.db.query(`SELECT id FROM ledger_entries WHERE tenant_id = $1`, [s.tenantId])).map((r: any) => String(r.id));

    // No opening balance once cash is in the books.
    // Not a new, empty shop: it has sold (owner decision: the opening balance is for a new empty shop only).
    expect(await call(s, 'owner', 'POST', '/cash/opening-balance', { drawer: 1400 })).toMatchObject({ status: 409, body: { code: 'SHOP_NOT_EMPTY' } });

    // Preview: the owner counts 1,400 in the drawer and 3,000 in the safe. Nothing is posted by it.
    expect((await call(s, 'accountant', 'POST', '/cash/reconciliation/preview', { countedDrawer: 1400, countedSafe: 3000 })).status).toBe(403);
    const pv = await call(s, 'owner', 'POST', '/cash/reconciliation/preview', { countedDrawer: 1400, countedSafe: 3000 });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body).toMatchObject({ counted: { drawer: 1400, safe: 3000 }, books: { drawer: 400, safe: 0 }, difference: { drawer: 1000, safe: 3000 }, after: { drawer: 1400, safe: 3000 }, offset: { kind: 'opening_equity' }, openDrawers: 0 });
    expect(pv.body.lines.map((l: any) => `${l.code} Dr ${l.debit} Cr ${l.credit}`)).toEqual(['11101 Dr 1000 Cr 0', '11106 Dr 3000 Cr 0', '31005 Dr 0 Cr 4000']);
    expect(pv.body.source.lastClose).toHaveLength(1);
    expect(pv.body.source).toMatchObject({ countedBy: 'owner', lastCloseLeftInDrawer: 1400 });
    expect((await history(s)).h).toBe(h0.h);
    expect(await gl(s)).toEqual(glBefore);
    // The P&L alternative, for the owner's decision: the same difference to Cash Overage Income.
    const pvAlt = await call(s, 'owner', 'POST', '/cash/reconciliation/preview', { countedDrawer: 1400, countedSafe: 3000, offset: 'over_short' });
    expect(pvAlt.body.lines.map((l: any) => `${l.code} Dr ${l.debit} Cr ${l.credit}`)).toEqual(['11101 Dr 1000 Cr 0', '11106 Dr 3000 Cr 0', '71004 Dr 0 Cr 4000']);

    // Confirm: needs a reason, the exact preview, the owner, and no open drawer.
    const body = { countedDrawer: 1400, countedSafe: 3000, previewHash: pv.body.previewHash, reason: 'Opening float and safe cash were never in the books' };
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', { ...body, reason: '' })).body.code).toBe('CASH_REASON_REQUIRED');
    expect((await call(s, 'cashier', 'POST', '/cash/reconciliation', body)).status).toBe(403);
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', { ...body, countedSafe: 2999 })).body.code).toBe('PREVIEW_STALE');
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', { ...body, previewHash: 'x' })).body.code).toBe('PREVIEW_STALE');
    expect(await gl(s)).toEqual(glBefore);

    // A backup comes first (owner decision): if it fails, nothing is posted.
    const cash = await import('../openingCashService.js');
    cash.setReconciliationBackupRunner(async () => { throw new Error('pg_dump failed: disk full'); });
    const noBackup = await call(s, 'owner', 'POST', '/cash/reconciliation', body);
    expect(noBackup).toMatchObject({ status: 409, body: { code: 'BACKUP_FAILED' } });
    expect(await gl(s)).toEqual(glBefore);
    cash.setReconciliationBackupRunner(async () => ({ filename: 'myshop_test_before_reconciliation.dump' }));
    // Cloud has no per-shop backup here: the operator's backup must be named.
    process.env.MYSHOP_EDITION = 'cloud';
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', body)).body.code).toBe('BACKUP_REFERENCE_REQUIRED');
    process.env.MYSHOP_EDITION = 'simple';
    expect(await gl(s)).toEqual(glBefore);
    const r = await call(s, 'owner', 'POST', '/cash/reconciliation', body);
    expect(r.body.reconciliation?.backup).toEqual({ kind: 'database', ref: 'myshop_test_before_reconciliation.dump' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const glAfter = await gl(s);
    expect(glAfter).toMatchObject({ cashOnHand: 1400, cashInSafe: 3000, openingEquity: -4000, overage: 0 });
    await assertBooks(S.db, s.tenantId);
    // The closed Z and every earlier ledger line are unchanged; exactly one new journal (3 lines) was added.
    expect(await zMd5()).toBe(z0);
    expect(await historyOf(s, ids0)).toBe(h0.h);
    const added = await S.db.query(`SELECT le.id FROM ledger_entries le WHERE le.tenant_id = $1 AND NOT (le.id = ANY($2::text[]))`, [s.tenantId, ids0]);
    expect(added).toHaveLength(3);
    const je = (await S.db.query(`SELECT source_module FROM journal_entries WHERE id = $1`, [r.body.reconciliation.journalEntryId]))[0];
    expect(je.source_module).toBe('CashReconciliation');
    expect((await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'cash'`, [s.tenantId])).map((a: any) => a.action)).toEqual(['cash_reconciled']);
    // Retrying the same confirm (a new request) is refused: the books already match.
    const again = await call(s, 'owner', 'POST', '/cash/reconciliation/preview', { countedDrawer: 1400, countedSafe: 3000 });
    expect(again.body).toMatchObject({ nothingToPost: true, difference: { drawer: 0, safe: 0 } });
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', { ...body, previewHash: again.body.previewHash })).body.code).toBe('CASH_ALREADY_MATCHES');
    // An open drawer blocks a reconciliation (its count is not final).
    expect((await call(s, 'owner', 'POST', '/day/open', { openingCash: 1400 })).status).toBe(201);
    const pvOpen = await call(s, 'owner', 'POST', '/cash/reconciliation/preview', { countedDrawer: 1500, countedSafe: 3000 });
    expect(pvOpen.body.openDrawers).toBe(1);
    expect((await call(s, 'owner', 'POST', '/cash/reconciliation', { countedDrawer: 1500, countedSafe: 3000, previewHash: pvOpen.body.previewHash, reason: 'Count again' })).body.code).toBe('DRAWER_OPEN');
    // Opening the next day with its counted float posted nothing either.
    expect(await gl(s)).toEqual(glAfter);
    const st = (await call(s, 'owner', 'GET', '/cash/books')).body;
    expect(st.reconciliations).toHaveLength(1);
    out.existingShop = { zMd5: z0, zUnchanged: (await zMd5()) === z0, historyUnchanged: (await historyOf(s, ids0)) === h0.h, glBefore, glAfter, preview: pv.body, previewOverShort: { lines: pvAlt.body.lines } };
  });
});
