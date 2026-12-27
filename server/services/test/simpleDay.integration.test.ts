import {mapSyntheticExpenses} from '../corrections/test/kit.js';
/**
 * WP-21 (Simple): the day. Over HTTP with the real day, shift, shop and expense routers, on a throwaway PostgreSQL.
 * - the day never opens by itself; the owner or an allowed cashier confirms the opening cash;
 * - the opening cash is prefilled from the last counted close, less cash taken out after it; a different amount needs a
 *   reason and is audited;
 * - a restart or a retry after a lost answer never opens a second day or changes the opening amount;
 * - a missed close: the old day stays the drawer (warned), nothing opens on its own;
 * - after closing: cash is refused (no drawer), cash taken out is recorded without touching the Z; the Z stays byte-for-byte;
 * - Close day's print and backup steps record failures as failures, can be retried, and never reopen the day.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, key, purchase, services, Shop } from '../corrections/test/kit.js';
import { terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Simple day (real PostgreSQL, over HTTP)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  let edition: string | undefined;
  let day: typeof import('../dayService.js');
  const shops: Shop[] = [];
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  type Who = keyof typeof roleOf;
  const call = async (s: Shop, who: Who, method: string, path: string, body?: unknown, idemKey?: string) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who],
        ...(method === 'POST' ? { 'Idempotency-Key': idemKey ?? `test-${randomUUID()}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null), replayed: r.headers.get('idempotent-replayed') === 'true' };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    day = await import('../dayService.js');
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
    app.use('/api/shop/shifts', (await import('../../api/routes/shifts.js')).default);
    app.use('/api/shop/expenses', (await import('../../api/routes/expenses.js')).default);
    app.use('/api/shop/corrections', (await import('../../api/routes/corrections.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  let seq = 0;
  const saleBody = (s: Shop, p: string, amount: number) => ({
    saleNumber: `WP21-${Date.now()}-${++seq}`, subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount, totalPaid: amount, changeDue: 0,
    paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount, bankAccountId: s.cashId }],
    items: [{ productId: p, quantity: 1, unitPrice: amount, taxAmount: 0, discountAmount: 0, subtotal: amount }],
  });
  const days = async (s: Shop) => S.db.query(`SELECT * FROM cashier_shifts WHERE tenant_id = $1 AND is_day ORDER BY opening_time`, [s.tenantId]);
  const zText = async (s: Shop, id: string) => (await S.db.query(`SELECT z_snapshot::text AS z, closing_cash_actual, variance_amount FROM cashier_shifts WHERE id = $1`, [id]))[0];
  async function shop() {
    const s = await createShop(S.db, 'wp21-day');
    shops.push(s);
    const t = await terminal(S.db, s);
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 200, cost: 60 }]);
    return { s, t, p };
  }

  it('first day: nothing opens by itself; a cashier needs the owner\'s permission; the opening is audited', async () => {
    const { s, p } = await shop();
    const cur = await call(s, 'owner', 'GET', '/day/current');
    expect(cur.body).toMatchObject({ day: null, suggestion: null, canControl: true });
    // No drawer until someone opens the day: a cash sale is refused, and it does not open a day.
    expect((await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 100))).body.code).toBe('SALE_NEEDS_DAY');
    // Owner decision Q1: not even a khata sale before the day is opened.
    expect((await call(s, 'owner', 'POST', '/sales', { ...saleBody(s, p, 100), customerId: s.customerId, paymentMethod: 'Khata / Credit', paymentDetails: [{ method: 'Khata / Credit', amount: 100 }] })).body.code).toBe('SALE_NEEDS_DAY');
    expect(await days(s)).toHaveLength(0);
    expect((await call(s, 'cashier', 'GET', '/day/current')).body.canControl).toBe(false);
    expect(await call(s, 'cashier', 'POST', '/day/open', { openingCash: 1000 })).toMatchObject({ status: 403, body: { code: 'DAY_NOT_ALLOWED' } });
    expect(await call(s, 'accountant', 'POST', '/day/open', { openingCash: 1000 })).toMatchObject({ status: 403 });
    // The owner allows the cashier; the cashier opens it.
    await S.db.query(`UPDATE users SET day_control = TRUE WHERE id = $1`, [s.cashier]);
    const opened = await call(s, 'cashier', 'POST', '/day/open', { openingCash: 1000 });
    expect(opened.status).toBe(201);
    expect(opened.body.day).toMatchObject({ status: 'open', openingCash: 1000, openingSuggested: null, openedBy: s.cashier });
    const audit = await S.db.query(`SELECT action, actor_id, after FROM audit_log WHERE tenant_id = $1 AND entity = 'day'`, [s.tenantId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'day_opened', actor_id: s.cashier, after: { openingCash: 1000 } });
    // Now the owner's and the cashier's cash both go into the one day.
    const a = await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 150));
    const b = await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 250));
    expect([a.status, b.status]).toEqual([201, 201]);
    const rows = await S.db.query(`SELECT DISTINCT shift_id FROM shop_sales WHERE tenant_id = $1`, [s.tenantId]);
    expect(rows).toEqual([{ shift_id: opened.body.day.id }]);
    expect((await S.shifts.getShiftStats(s.tenantId, opened.body.day.id)).expectedCash).toBe(1400);
    // No separate shift can start beside the open day.
    expect((await call(s, 'cashier2', 'POST', '/shifts/start', { terminalId: opened.body.day.terminalId, openingCash: 0 })).body.code).toBe('DAY_IS_OPEN');
  });

  it('retry after a lost answer and an overnight restart: one day, opening unchanged', async () => {
    const { s } = await shop();
    const key = `open-${randomUUID()}`;
    const first = await call(s, 'owner', 'POST', '/day/open', { openingCash: 700 }, key);
    // The answer was lost: the app repeats the same save with the same key.
    const again = await call(s, 'owner', 'POST', '/day/open', { openingCash: 700 }, key);
    expect(first.status).toBe(201);
    expect(again).toMatchObject({ status: 201, replayed: true });
    expect(again.body.day.id).toBe(first.body.day.id);
    // A new attempt (new key, other amount, e.g. a second tab) is refused and changes nothing.
    const other = await call(s, 'owner', 'POST', '/day/open', { openingCash: 9999, reason: 'second tab typed another amount' });
    expect(other).toMatchObject({ status: 409, body: { code: 'DAY_ALREADY_OPEN', day: { id: first.body.day.id, openingCash: 700 } } });
    // Parallel opens: one day only.
    const burst = await Promise.all([1, 2, 3].map(() => call(s, 'owner', 'POST', '/day/open', { openingCash: 700 })));
    expect(burst.every((r) => r.status === 409)).toBe(true);
    // Overnight restart: a fresh service (as after the API restarts) finds the same day and opens nothing.
    const fresh = new day.DayService();
    const cur = await fresh.current(s.tenantId, { id: s.owner, role: 'admin' });
    expect(cur.day).toMatchObject({ id: first.body.day.id, openingCash: 700, status: 'open' });
    const all = await days(s);
    expect(all).toHaveLength(1);
    expect(parseFloat(all[0].opening_cash)).toBe(700);
  });

  it('missed close: the old day stays the drawer and is flagged; nothing opens on its own; counted cash seeds the next day', async () => {
    const { s, p } = await shop();
    const d1 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 500 })).body.day;
    await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 300));
    // Nobody closed it; it is now "yesterday".
    await S.db.query(`UPDATE cashier_shifts SET business_date = business_date - 1 WHERE id = $1`, [d1.id]);
    const cur = (await call(s, 'owner', 'GET', '/day/current')).body;
    expect(cur).toMatchObject({ missedClose: true, day: { id: d1.id } });
    // A sale today still has a drawer (the open day), and no second day appears.
    expect((await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 200))).status).toBe(201);
    expect(await days(s)).toHaveLength(1);
    // Close it now, with the count.
    const closed = await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1000 });
    expect(closed.status).toBe(200);
    expect(closed.body.day).toMatchObject({ status: 'closed', closingExpected: 1000, closingCounted: 1000, variance: 0 });
    const next = (await call(s, 'owner', 'GET', '/day/current')).body;
    expect(next).toMatchObject({ day: null, missedClose: false, suggestion: { amount: 1000, counted: 1000, fromShiftId: d1.id } });
  });

  it('cash taken out after closing: the Z stays unchanged; the next suggestion accounts for it; a different actual amount needs a reason', async () => {
    const { s, p } = await shop();
    const d1 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 1000 })).body.day;
    await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 400));
    // A cash expense from the drawer lowers the expected cash (Simple: counter cash always has a drawer).
    await mapSyntheticExpenses(S,s.tenantId);
    const acct = (await S.db.query(`SELECT account_id FROM expense_categories WHERE tenant_id = $1 AND is_system AND sort_order=2 LIMIT 1`, [s.tenantId]))[0].account_id;
    const exp = await call(s, 'owner', 'POST', '/expenses', { expenseDate: new Date().toISOString().slice(0, 10), accountId: acct, amount: 100, paymentAccountId: s.cashId, paymentMethod: 'CASH', description: 'Tea for staff' });
    expect(exp.status).toBe(201);
    expect((await S.shifts.getShiftStats(s.tenantId, d1.id)).expectedCash).toBe(1300);
    // Count 1290: a shortage needs a reason.
    expect((await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1290 })).body.code).toBe('VARIANCE_REASON_REQUIRED');
    const closeKey = `close-${randomUUID()}`;
    const closed = await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1290, varianceReason: 'coin short at count' }, closeKey);
    expect(closed.body.day).toMatchObject({ closingExpected: 1300, closingCounted: 1290, variance: -10 });
    const z0 = await zText(s, d1.id);
    // Lost answer on close: the same key replays; a new attempt is refused; the Z is not recomputed.
    expect(await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1290, varianceReason: 'coin short at count' }, closeKey)).toMatchObject({ status: 200, replayed: true });
    expect((await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1500, varianceReason: 'recount' })).body.code).toBe('DAY_ALREADY_CLOSED');
    // After closing: cash has no drawer; the day cannot be reopened.
    expect((await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 50))).body.code).toBe('SALE_NEEDS_DAY');
    expect((await call(s, 'owner', 'POST', `/shifts/${d1.id}/reopen`, {})).body.code).toBe('DAY_CLOSED_FINAL');
    expect((await call(s, 'owner', 'POST', `/shifts/${d1.id}/close`, { closingCashActual: 1 })).body.code).toBe('USE_DAY_SUMMARY');
    // The owner takes 790 to the safe after closing (a cashier may not record it; more than the drawer is refused).
    expect((await call(s, 'cashier', 'POST', '/day/transfers', { amount: 790, note: 'to the safe overnight' })).status).toBe(403);
    expect((await call(s, 'owner', 'POST', '/day/transfers', { amount: 5000, note: 'to the safe overnight' })).body.code).toBe('TRANSFER_EXCEEDS_DRAWER');
    expect((await call(s, 'owner', 'POST', '/day/transfers', { amount: 790, note: 'x' })).body.code).toBe('TRANSFER_NOTE_REQUIRED');
    const tr = await call(s, 'owner', 'POST', '/day/transfers', { amount: 790, note: 'to the safe overnight' });
    expect(tr).toMatchObject({ status: 201, body: { suggestion: { amount: 500, counted: 1290, takenOut: 790 } } });
    expect(await zText(s, d1.id)).toEqual(z0);
    // Next morning the drawer actually holds 480: the suggested 500 is shown; a different amount needs a reason.
    const miss = await call(s, 'owner', 'POST', '/day/open', { openingCash: 480 });
    expect(miss).toMatchObject({ status: 400, body: { code: 'OPENING_REASON_REQUIRED', suggestion: { amount: 500 } } });
    expect(await days(s)).toHaveLength(1);
    const d2 = await call(s, 'owner', 'POST', '/day/open', { openingCash: 480, reason: '20 used for change at the bank' });
    expect(d2.body.day).toMatchObject({ openingCash: 480, openingSuggested: 500, openingReason: '20 used for change at the bank' });
    const audit = (await S.db.query(`SELECT reason, before, after FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 AND action = 'day_opened'`, [s.tenantId, d2.body.day.id]))[0];
    expect(audit).toMatchObject({ reason: '20 used for change at the bank', before: { suggestedOpeningCash: 500 }, after: { openingCash: 480, changedFromSuggestion: true } });
    // Transfers are for a closed drawer only.
    expect((await call(s, 'owner', 'POST', '/day/transfers', { amount: 10, note: 'to the safe overnight' })).body.code).toBe('DAY_IS_OPEN');
    // The closed day's Z is still exactly as closed.
    expect(await zText(s, d1.id)).toEqual(z0);
  });

  it('Close day & print: a failed print or backup is recorded as failed, can be retried, and the day stays closed with its Z', async () => {
    const { s, p } = await shop();
    const d1 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 200 })).body.day;
    await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 100));
    expect((await call(s, 'owner', 'POST', `/day/${d1.id}/backup`)).body.code).toBe('DAY_NOT_CLOSED');
    await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 300 });
    const z0 = await zText(s, d1.id);
    const zApi = await call(s, 'owner', 'GET', `/day/${d1.id}/z`);
    expect(zApi.body).toMatchObject({ closing: { expected: 300, actual: 300, variance: 0 } });
    // The printer failed (e.g. out of paper / a file printer / timeout).
    const pr = await call(s, 'owner', 'POST', `/day/${d1.id}/print`, { ok: false, detail: 'Printer did not answer within 20 s' });
    expect(pr.body).toMatchObject({ ok: false, steps: { print: { ok: false, detail: 'Printer did not answer within 20 s' }, backup: null } });
    // The backup failed.
    day.setDayBackupRunner(async () => { throw new Error('pg_dump failed: disk full'); });
    const b1 = await call(s, 'owner', 'POST', `/day/${d1.id}/backup`);
    expect(b1).toMatchObject({ status: 200, body: { ok: false, detail: 'pg_dump failed: disk full' } });
    let sum = (await call(s, 'owner', 'GET', `/day/summary`)).body;
    expect(sum.days[0]).toMatchObject({ day: { status: 'closed' }, steps: { print: { ok: false }, backup: { ok: false } } });
    // Retry both: now they succeed; the latest outcome is shown.
    day.setDayBackupRunner(async () => ({ filename: 'myshop_test_auto.dump' }));
    expect((await call(s, 'owner', 'POST', `/day/${d1.id}/backup`)).body).toMatchObject({ ok: true, detail: 'myshop_test_auto.dump' });
    await call(s, 'owner', 'POST', `/day/${d1.id}/print`, { ok: true });
    sum = (await call(s, 'owner', 'GET', `/day/summary`)).body;
    expect(sum.days[0].steps).toMatchObject({ print: { ok: true }, backup: { ok: true, detail: 'myshop_test_auto.dump' } });
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM day_close_steps WHERE shift_id = $1`, [d1.id]))[0].n).toBe(4);
    // None of it touched the day or its Z.
    expect(await zText(s, d1.id)).toEqual(z0);
    expect((await days(s))[0].status).toBe('closed');
    // A print outcome must be stated.
    expect((await call(s, 'owner', 'POST', `/day/${d1.id}/print`, {})).body.code).toBe('STEP_OUTCOME_REQUIRED');
  });

  it('cash expenses: the open day\'s drawer; after close only the owner\'s safe with a note; bank payments untouched', async () => {
    const { s } = await shop();
    await mapSyntheticExpenses(S,s.tenantId);
    const acct = (await S.db.query(`SELECT account_id FROM expense_categories WHERE tenant_id = $1 AND is_system AND sort_order=2 LIMIT 1`, [s.tenantId]))[0].account_id;
    const body = (extra: Record<string, unknown> = {}) => ({ expenseDate: new Date().toISOString().slice(0, 10), accountId: acct, amount: 40, paymentAccountId: s.cashId, paymentMethod: 'CASH', description: 'Milk', ...extra });
    // No day: cash has no drawer (the accountant cannot use the safe; the owner can, with a note).
    expect((await call(s, 'accountant', 'POST', '/expenses', body())).body.code).toBe('CASH_NEEDS_SHIFT');
    expect((await call(s, 'accountant', 'POST', '/expenses', body({ cashSource: { safe: true, note: 'from the safe tonight' } }))).body.code).toBe('SAFE_OWNER_ONLY');
    expect((await call(s, 'owner', 'POST', '/expenses', body({ cashSource: { safe: true, note: 'x' } }))).body.code).toBe('SAFE_NOTE_REQUIRED');
    const safe = await call(s, 'owner', 'POST', '/expenses', body({ cashSource: { safe: true, note: 'paid the milkman from the safe' } }));
    expect(safe.status).toBe(201);
    expect((await S.db.query(`SELECT cash_source, cash_note FROM expenses WHERE id = $1`, [safe.body.id]))[0]).toEqual({ cash_source: 'safe', cash_note: 'paid the milkman from the safe' });
    // Day open: the accountant's cash expense leaves the day's drawer.
    const d = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 500 })).body.day;
    const drawer = await call(s, 'accountant', 'POST', '/expenses', body());
    expect(drawer.status).toBe(201);
    expect((await S.db.query(`SELECT shift_id FROM shift_expenses WHERE expense_id = $1`, [drawer.body.id]))[0].shift_id).toBe(d.id);
    expect((await S.shifts.getShiftStats(s.tenantId, d.id)).expectedCash).toBe(460);
    const sum = (await call(s, 'owner', 'GET', '/day/summary')).body;
    expect(sum.days[0].cashOut).toMatchObject([{ amount: 40 }]);
  });

  it('correction workflow instead of reopening: a wrong sale is reversed into today, a miscount is corrected; the closed Z never changes', async () => {
    const { s, p } = await shop();
    const d1 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 1000 })).body.day;
    const wrong = (await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 200))).body.id;
    await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 1200 });
    const z0 = await zText(s, d1.id);
    // The brief's "Reopen day" is refused: it would clear the stored Z the slip was printed from.
    expect((await call(s, 'owner', 'POST', `/shifts/${d1.id}/reopen`, {})).body.code).toBe('DAY_CLOSED_FINAL');
    // Next morning.
    const d2 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 1200 })).body.day;
    // 1. Yesterday's sale was a mistake: Reverse it (WP-17); its cash leaves TODAY's drawer.
    const src = { shiftId: d2.id };
    const pv = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'sale', id: wrong, action: 'reverse', cashSource: src });
    expect(pv.body.blocking).toEqual([]);
    const rv = await call(s, 'owner', 'POST', '/corrections', { entity: 'sale', id: wrong, action: 'reverse', cashSource: src, reason: 'Rung up by mistake yesterday', idempotencyKey: key(), previewHash: pv.body.previewHash });
    expect(rv.status).toBeLessThan(300);
    expect((await S.shifts.getShiftStats(s.tenantId, d2.id)).expectedCash).toBe(1000);
    // 2. Yesterday's count was 50 too high (a note counted twice): correct the count (owner, reason).
    expect((await call(s, 'cashier', 'POST', `/day/${d1.id}/count-correction`, { countedCash: 1150, reason: 'note counted twice' })).status).toBe(403);
    expect((await call(s, 'owner', 'POST', `/day/${d1.id}/count-correction`, { countedCash: 1150, reason: 'x' })).body.code).toBe('COUNT_REASON_REQUIRED');
    expect((await call(s, 'owner', 'POST', `/day/${d2.id}/count-correction`, { countedCash: 1, reason: 'still open day' })).body.code).toBe('DAY_NOT_CLOSED');
    const cc = await call(s, 'owner', 'POST', `/day/${d1.id}/count-correction`, { countedCash: 1150, reason: 'A 50 note was counted twice' });
    expect(cc).toMatchObject({ status: 201, body: { correction: { previous: 1200, corrected: 1150, difference: -50 } } });
    expect((await call(s, 'owner', 'POST', `/day/${d1.id}/count-correction`, { countedCash: 1150, reason: 'same again twice' })).body.code).toBe('COUNT_UNCHANGED');
    // The closed day shows both, and its Z is byte-identical.
    const sum = (await call(s, 'owner', 'GET', `/day/summary?date=${d1.businessDate}`)).body;
    const e1 = sum.days.find((x: any) => x.day.id === d1.id);
    expect(e1.afterClose.countCorrections).toMatchObject([{ previous: 1200, corrected: 1150, difference: -50, reason: 'A 50 note was counted twice' }]);
    expect(e1.afterClose.corrections).toMatchObject([{ kind: 'sale', reverses: expect.any(String), postedToShiftId: d2.id }]);
    expect(await zText(s, d1.id)).toEqual(z0);
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'day' ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a: any) => a.action)).toContain('day_count_corrected');
    await assertBooks(S.db, s.tenantId);
  });

  it('a corrected count feeds the next opening suggestion', async () => {
    const { s } = await shop();
    const d1 = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 500 })).body.day;
    await call(s, 'owner', 'POST', '/day/close', { dayId: d1.id, countedCash: 500 });
    await call(s, 'owner', 'POST', `/day/${d1.id}/count-correction`, { countedCash: 480, reason: 'recounted: 20 short' });
    expect((await call(s, 'owner', 'GET', '/day/current')).body.suggestion).toMatchObject({ amount: 480, counted: 480, countCorrected: true });
    await assertBooks(S.db, s.tenantId);
  });

  it('Simple UAT opens one business day with a zero drawer and no legacy shift', async () => {
    const { s, t: terminal } = await shop();
    const { tenantId: t, owner } = s;
    const shifts = S.shifts;
    const service = day.getDayService();
    const actor = { id: owner, role: 'admin' };
    const before = await service.current(t, actor);
    expect(before.openShifts).toEqual([]);
    if (!before.day) await service.open(t, actor, { openingCash: 0 });
    const current = await service.current(t, actor);
    const shift = await shifts.getCurrentShift(t, owner, terminal);
    expect(current.day?.id).toBe(shift?.id);
    expect(current.day?.businessDate).toBe(current.today);
    expect(current.openShifts).toEqual([]);
    expect((await shifts.getShiftStats(t, current.day!.id)).expectedCash).toBe(0);
  });

  it('protects the owner legacy count, freezes the Z and carries the count once', async () => {
    const { s, t } = await shop();
    const old = await S.shifts.startShift(s.tenantId, s.owner, t, 430);
    const close = (who: Who, count: number, varianceReason?: string) =>
      call(s, who, 'POST', '/shifts/' + old.id + '/close', { closingCashActual: count, varianceReason });
    expect((await close('accountant', 430)).status).toBe(403);
    expect((await close('cashier', 430)).status).toBe(403);
    expect((await close('owner', 420)).status).toBe(400);
    const results = await Promise.all([close('owner', 430), close('owner', 430)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    const z = await zText(s, old.id);
    expect(z.z).toBeTruthy();
    expect(Number(z.variance_amount)).toBe(0);
    expect((await close('owner', 410, 'duplicate')).status).toBe(400);
    expect(await zText(s, old.id)).toEqual(z);
    const cur = (await call(s, 'owner', 'GET', '/day/current')).body;
    expect(cur.openShifts).toHaveLength(0);
    expect(cur.suggestion.amount).toBe(430);
    const opened = await call(s, 'owner', 'POST', '/day/open', { openingCash: 430 });
    expect(opened.status).toBe(201);
    expect((await call(s, 'owner', 'POST', '/shifts/' + opened.body.day.id + '/close', { closingCashActual: 430 })).status).toBe(409);
    await assertBooks(S.db, s.tenantId);
  });

  it('records an explained shortage on legacy closure', async () => {
    const { s, t } = await shop();
    const old = await S.shifts.startShift(s.tenantId, s.owner, t, 430);
    const closed = await call(s, 'owner', 'POST', '/shifts/' + old.id + '/close',
      { closingCashActual: 425, varianceReason: 'counted short' });
    expect(closed.status).toBe(200);
    expect(Number((await zText(s, old.id)).variance_amount)).toBe(-5);
    await assertBooks(S.db, s.tenantId);
  });

  it('a shift from before Day Summary blocks opening the day until it is closed', async () => {
    const { s, t } = await shop();
    const legacy = await S.shifts.startShift(s.tenantId, s.cashier, t, 100);
    expect((await call(s, 'owner', 'POST', '/day/open', { openingCash: 0 })).body.code).toBe('SHIFT_OPEN');
    await S.shifts.closeShift(s.tenantId, legacy.id, { closingCashActual: 100 });
    // The legacy shift's count seeds the first day.
    const cur = (await call(s, 'owner', 'GET', '/day/current')).body;
    expect(cur.suggestion).toMatchObject({ amount: 100, fromShiftId: legacy.id, fromIsDay: false });
    expect((await call(s, 'owner', 'POST', '/day/open', { openingCash: 100 })).status).toBe(201);
  });
});
