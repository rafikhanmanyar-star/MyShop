import {mapSyntheticExpenses} from './kit.js';
/**
 * WP-17a over HTTP with the real routers and a real PostgreSQL migrated to 091 (throwaway database only):
 * role checks, the approval queue (no self-approval, cashier sees only own requests), and the legacy
 * edit/delete routes answering 409 USE_CORRECTIONS so every client — old ones included — shows where to go.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, counts, createShop, dropShop, key, PASSWORD, purchase, sell, services, Shop } from './kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('corrections over HTTP (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  const shops: Shop[] = [];
  const shop = async () => {
    const s = await createShop(S.db, 'wp17-api');
    shops.push(s);
    return s;
  };
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  /** `client`: the X-MyShop-Client header the current app sends; null = a screen loaded before WP-17. */
  const call = async (s: Shop, who: keyof typeof roleOf, method: string, path: string, body?: unknown, client: string | null = null) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who],
        ...(client ? { 'x-myshop-client': client } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const approvals = (s: Shop, on: boolean) =>
    S.db.query(
      `INSERT INTO shop_settings (tenant_id, approvals) VALUES ($1, $2::jsonb)
       ON CONFLICT (tenant_id) DO UPDATE SET approvals = EXCLUDED.approvals`,
      [s.tenantId, JSON.stringify({ expenses: false, corrections: on, priceOverride: false, discountsAbovePct: null })]
    );
  /** A khata sale and a payment the cashier can correct. */
  const khataPayment = async (s: Shop) => {
    const p = await s.product('Milk', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    await sell(S.shop, s, p, 4, 150, 'Khata', s.customerId);
    const d = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    return S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 300, bankAccountId: s.cashId, applyToLedgerId: d });
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      // UAT25 triage: as tenantMiddleware does (req.userId / req.userRole are what the counter-cash rule reads).
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'u', role: req.userRole };
      next();
    });
    app.use('/api/shop', (await import('../legacyRefusals.js')).legacyRefusalRecorder);
    app.use('/api/shop/corrections', (await import('../../../api/routes/corrections.js')).default);
    app.use('/api/shop/procurement', (await import('../../../api/routes/procurement.js')).default);
    app.use('/api/shop/expenses', (await import('../../../api/routes/expenses.js')).default);
    app.use('/api/shop/khata', (await import('../../../api/routes/khata.js')).default);
    app.use('/api/shop/accounting', (await import('../../../api/routes/accounting.js')).default);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
  });

  it('roles: a cashier cannot preview or correct bills, supplier payments or expenses', async () => {
    const s = await shop();
    const p = await s.product('Rice', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 2, cost: 100 }]);
    const r = await call(s, 'cashier', 'POST', '/api/shop/corrections/preview', { entity: 'purchase_bill', id: bill, action: 'reverse' });
    expect(r.status).toBe(403);
    const r2 = await call(s, 'cashier', 'POST', '/api/shop/corrections', { entity: 'purchase_bill', id: bill, action: 'reverse', reason: 'x'.repeat(10), idempotencyKey: key() });
    expect(r2.status).toBe(403);
    // WP-17b: outside Simple (this suite runs as Cloud), sale corrections are refused by the server gate.
    const r3 = await call(s, 'owner', 'POST', '/api/shop/corrections/preview', { entity: 'sale', id: 'any', action: 'reverse' });
    expect(r3.status).toBe(200);
    expect(r3.body.blocking.map((b: any) => b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
  });

  it('approvals off: a cashier corrects a khata payment directly; a reason is required', async () => {
    const s = await shop();
    const pay = await khataPayment(s);
    const noReason = await call(s, 'cashier', 'POST', '/api/shop/corrections', { entity: 'khata_payment', id: pay, action: 'reverse', reason: 'no', idempotencyKey: key() });
    expect(noReason).toMatchObject({ status: 400, body: { code: 'REASON_REQUIRED' } });
    const ok = await call(s, 'cashier', 'POST', '/api/shop/corrections', { entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Customer paid twice', idempotencyKey: key() });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('applied');
    await assertBooks(S.db, s.tenantId);
  });

  it('approvals on: a cashier needs an approver; wrong password and self-approval fail; an owner at the counter approves', async () => {
    const s = await shop();
    await approvals(s, true);
    const pay = await khataPayment(s);
    const body = { entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Wrong customer' };
    expect((await call(s, 'cashier', 'POST', '/api/shop/corrections', { ...body, idempotencyKey: key() })).body.code).toBe('APPROVAL_REQUIRED');
    const users = await S.db.query(`SELECT id, username FROM users WHERE tenant_id = $1`, [s.tenantId]);
    const uname = (id: string) => users.find((u: any) => u.id === id).username;
    const wrong = await call(s, 'cashier', 'POST', '/api/shop/corrections', { ...body, idempotencyKey: key(), approver: { username: uname(s.owner), password: 'nope' } });
    expect(wrong).toMatchObject({ status: 403, body: { code: 'APPROVER_INVALID' } });
    const self = await call(s, 'cashier', 'POST', '/api/shop/corrections', { ...body, idempotencyKey: key(), approver: { username: uname(s.cashier), password: PASSWORD } });
    expect(self.body.code).toBe('APPROVER_ROLE');
    const ok = await call(s, 'cashier', 'POST', '/api/shop/corrections', { ...body, idempotencyKey: key(), approver: { username: uname(s.accountant), password: PASSWORD } });
    expect(ok.status).toBe(201);
    const row = (await S.db.query(`SELECT approved_by FROM khata_ledger WHERE id = $1`, [pay]))[0];
    expect(row.approved_by).toBe(s.accountant);
    const failures = await S.db.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'approval_failed'`, [s.tenantId]);
    expect(failures[0].n).toBe(2);
  });

  it('the queue: pending request, cashier sees only own status, approvers see it with a live preview, no self-decision', async () => {
    const s = await shop();
    await approvals(s, true);
    const pay = await khataPayment(s);
    const pending = await call(s, 'cashier', 'POST', '/api/shop/corrections', {
      entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Entered on the wrong day', idempotencyKey: key(), sendForApproval: true,
    });
    expect(pending).toMatchObject({ status: 202, body: { status: 'pending' } });
    const reqId = pending.body.requestId;
    // Nothing changed in the books yet.
    expect((await S.db.query(`SELECT correction_status FROM khata_ledger WHERE id = $1`, [pay]))[0].correction_status).toBeNull();
    // A second request for the same entry waits behind the first.
    const dup = await call(s, 'cashier2', 'POST', '/api/shop/corrections', {
      entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Entered twice', idempotencyKey: key(), sendForApproval: true,
    });
    expect(dup.body.code).toBe('ALREADY_PENDING');

    expect((await call(s, 'cashier', 'GET', '/api/shop/corrections/requests?scope=waiting')).status).toBe(403);
    const mine = await call(s, 'cashier', 'GET', '/api/shop/corrections/requests?scope=mine');
    expect(mine.body.map((r: any) => r.status)).toEqual(['pending']);
    expect((await call(s, 'cashier2', 'GET', '/api/shop/corrections/requests?scope=mine')).body).toEqual([]);
    expect((await call(s, 'cashier', 'POST', `/api/shop/corrections/requests/${reqId}/approve`, {})).status).toBe(403);
    expect((await call(s, 'cashier2', 'GET', `/api/shop/corrections/requests/${reqId}/preview`)).status).toBe(404);

    const waiting = await call(s, 'owner', 'GET', '/api/shop/corrections/requests?scope=waiting');
    expect(waiting.body).toHaveLength(1);
    expect(waiting.body[0]).toMatchObject({ id: reqId, requestedBy: 'Bilal', title: { amount: 300 } });
    const live = await call(s, 'owner', 'GET', `/api/shop/corrections/requests/${reqId}/preview`);
    expect(live.body.changed).toBe(false);
    expect((await call(s, 'owner', 'GET', '/api/shop/corrections/requests/count')).body.waiting).toBe(1);

    const approved = await call(s, 'owner', 'POST', `/api/shop/corrections/requests/${reqId}/approve`, {});
    expect(approved.body).toMatchObject({ status: 'applied', requestId: reqId });
    const row = (await S.db.query(`SELECT correction_status, corrected_by, approved_by FROM khata_ledger WHERE id = $1`, [pay]))[0];
    expect(row).toMatchObject({ correction_status: 'reversed', corrected_by: s.cashier, approved_by: s.owner });
    expect((await call(s, 'cashier', 'GET', '/api/shop/corrections/requests?scope=mine')).body[0]).toMatchObject({ status: 'applied', approverName: 'Karim' });
    const again = await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${reqId}/approve`, {});
    expect(again.body.code).toBe('REQUEST_DECIDED');
    const audit = await call(s, 'cashier', 'GET', `/api/shop/corrections/audit?entity=khata_payment&id=${pay}`);
    expect(audit.body.events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['correction_requested', 'reversed']));
    await assertBooks(S.db, s.tenantId);
  });

  it('the queue: reject needs a reason; a request whose entry changed is refused and shown as expired', async () => {
    const s = await shop();
    await approvals(s, true);
    const pay = await khataPayment(s);
    const req = await call(s, 'cashier', 'POST', '/api/shop/corrections', {
      entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Duplicate receipt', idempotencyKey: key(), sendForApproval: true,
    });
    expect((await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${req.body.requestId}/reject`, { reason: '' })).status).toBe(400);
    const rej = await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${req.body.requestId}/reject`, { reason: 'Payment is genuine' });
    expect(rej.body).toMatchObject({ status: 'rejected', decisionReason: 'Payment is genuine' });

    const req2 = await call(s, 'cashier', 'POST', '/api/shop/corrections', {
      entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Duplicate receipt', idempotencyKey: key(), sendForApproval: true,
    });
    // The owner reverses it directly meanwhile; the waiting request can no longer apply.
    await call(s, 'owner', 'POST', '/api/shop/corrections', { entity: 'khata_payment', id: pay, action: 'reverse', reason: 'Owner fixed it', idempotencyKey: key() });
    const late = await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${req2.body.requestId}/approve`, {});
    expect(late.status).toBe(409);
    const mine = await call(s, 'cashier', 'GET', '/api/shop/corrections/requests?scope=mine');
    expect(mine.body.map((r: any) => r.status).sort()).toEqual(['expired', 'rejected']);

    // Nobody decides their own request, whatever their role.
    const own = await S.db.query(
      `INSERT INTO correction_requests (tenant_id, idempotency_key, entity, entity_id, action, status, reason, requested_by, requested_role)
       VALUES ($1, $2, 'khata_payment', 'x', 'reverse', 'pending', 'test', $3, 'accountant') RETURNING id`,
      [s.tenantId, key(), s.accountant]
    );
    expect((await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${own[0].id}/approve`, {})).body.code).toBe('SELF_APPROVAL');
    expect((await call(s, 'accountant', 'POST', `/api/shop/corrections/requests/${own[0].id}/reject`, { reason: 'no' })).body.code).toBe('SELF_APPROVAL');
  });

  it('T29: legacy edit/delete of posted records answer 409 USE_CORRECTIONS with the way to correct; drafts still work', async () => {
    const s = await shop();
    const p = await s.product('Tea', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 3, cost: 100 }]);
    const patch = await call(s, 'owner', 'PATCH', `/api/shop/procurement/purchase-bills/${bill}`, { billNumber: 'X', billDate: '2026-09-25', items: [], subtotal: 0, taxTotal: 0, totalAmount: 0 });
    expect(patch).toMatchObject({ status: 409, body: { code: 'USE_CORRECTIONS', entity: 'purchase_bill', id: bill } });
    expect(patch.body.error).toMatch(/choose Correct…/);
    expect((await call(s, 'owner', 'DELETE', `/api/shop/procurement/purchase-bills/${bill}`)).body.code).toBe('USE_CORRECTIONS');
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 100, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-25', allocations: [{ purchaseBillId: bill, amount: 100 }],
    });
    expect((await call(s, 'owner', 'PUT', `/api/shop/procurement/supplier-payments/${pay}`, { amount: 1 })).body.code).toBe('USE_CORRECTIONS');
    expect((await call(s, 'owner', 'DELETE', `/api/shop/procurement/supplier-payments/${pay}`)).body.code).toBe('USE_CORRECTIONS');
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' LIMIT 1`, [s.tenantId]))[0].id;
    const e = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 50, paymentAccountId: s.cashId });
    expect((await call(s, 'owner', 'DELETE', `/api/shop/expenses/${e.id}`)).body.code).toBe('USE_CORRECTIONS');
    const kpay = await khataPayment(s);
    expect((await call(s, 'cashier', 'PUT', `/api/shop/khata/ledger/${kpay}`, { type: 'credit', amount: 1 })).body.code).toBe('USE_CORRECTIONS');
    expect((await call(s, 'cashier', 'DELETE', `/api/shop/khata/ledger/${kpay}`)).body.code).toBe('USE_CORRECTIONS');
    const j = (await S.db.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_id = $2`, [s.tenantId, bill]))[0].id;
    expect((await call(s, 'owner', 'DELETE', `/api/shop/accounting/journal-entries/${j}`)).body.code).toBe('USE_CORRECTIONS');
    // Drafts are not posted: they can still be edited and deleted in place.
    const draft = await S.procurement.createPurchaseBill(s.tenantId, {
      supplierId: s.vendorId, billNumber: 'PB-DRAFT', billDate: '2026-09-25', items: [{ productId: p, quantity: 1, unitCost: 100, subtotal: 100 }],
      subtotal: 100, taxTotal: 0, totalAmount: 100, paymentStatus: 'Credit', saveAsDraft: true,
    });
    expect((await call(s, 'owner', 'DELETE', `/api/shop/procurement/purchase-bills/${draft}`)).status).toBe(200);
    // New ordinary records with negative amounts are refused by the API.
    const neg = await call(s, 'owner', 'POST', '/api/shop/procurement/supplier-payments', {
      supplierId: s.vendorId, amount: -10, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-25', allocations: [],
    });
    expect(neg.status).toBe(400);
    await assertBooks(S.db, s.tenantId);
  });

  it('T31: old screens — each refused edit/delete is recorded; the updated app lists them to that operator only, then they are acknowledged', async () => {
    const s = await shop();
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' LIMIT 1`, [s.tenantId]))[0].id;
    const e1 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 1200, paymentAccountId: s.cashId, description: 'Rent' });
    const e2 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 300, paymentAccountId: s.cashId, description: 'Tea' });
    const p = await s.product('Oil', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 2, cost: 100 }]);
    const j = (await S.db.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_id = $2`, [s.tenantId, bill]))[0].id;
    const kpay = await khataPayment(s);
    const e1Row = (await S.db.query(`SELECT * FROM expenses WHERE id = $1`, [e1.id]))[0];
    const c0 = await counts(S.db, s.tenantId);

    // The old bulk delete sends one DELETE per selected expense (no header); both are refused, nothing is removed.
    const old = await Promise.all([e1.id, e2.id].map((id) => call(s, 'owner', 'DELETE', `/api/shop/expenses/${id}`)));
    expect(old.map((r) => [r.status, r.body.code])).toEqual([[409, 'USE_CORRECTIONS'], [409, 'USE_CORRECTIONS']]);
    expect(await call(s, 'owner', 'DELETE', `/api/shop/accounting/journal-entries/${j}`)).toMatchObject({ status: 409 });
    expect(await call(s, 'cashier', 'DELETE', `/api/shop/khata/ledger/${kpay}`)).toMatchObject({ status: 409 });
    expect(await call(s, 'cashier', 'PUT', `/api/shop/khata/ledger/${kpay}`, { type: 'credit', amount: 1 })).toMatchObject({ status: 409 });
    // The current app sends its header: refused the same way, but it already shows the answer, so it is not listed.
    expect(await call(s, 'owner', 'DELETE', `/api/shop/expenses/${e2.id}`, undefined, 'web/1.0.0')).toMatchObject({ status: 409 });

    expect((await S.db.query(`SELECT * FROM expenses WHERE id = $1`, [e1.id]))[0]).toEqual(e1Row);
    const c1 = await counts(S.db, s.tenantId);
    expect({ ...c1, audit_log: 0 }).toEqual({ ...c0, audit_log: 0 }); // only audit rows were added
    expect(c1.audit_log - c0.audit_log).toBe(6);

    const owner = await call(s, 'owner', 'GET', '/api/shop/corrections/legacy-refusals', undefined, 'web/1.0.0');
    // The two deletes were sent at the same moment (as the old bulk delete does), so their order is not fixed.
    const listed = owner.body.refusals.map((r: any) => [r.action, r.entity, r.record, r.stillRecorded]);
    expect(listed).toHaveLength(3);
    expect(listed).toEqual(expect.arrayContaining([
      ['Delete', 'expense', 'Expense · Rent · 1200.00 · 2026-09-25', true],
      ['Delete', 'expense', 'Expense · Tea · 300.00 · 2026-09-25', true],
      ['Delete', 'journal', expect.stringMatching(/^Journal entry · .*200\.00/), true],
    ]));
    const cashier = await call(s, 'cashier', 'GET', '/api/shop/corrections/legacy-refusals', undefined, 'web/1.0.0');
    expect(cashier.body.refusals.map((r: any) => [r.action, r.entity, r.record])).toEqual([
      ['Delete', 'khata_payment', 'Khata payment · Ahmed Khan · 300.00 · ' + cashier.body.refusals[0].record.slice(-10)],
      ['Edit', 'khata_payment', expect.stringMatching(/^Khata payment · Ahmed Khan · 300.00/)],
    ]);
    // The record's own audit trail shows the refusal too.
    const trail = await call(s, 'owner', 'GET', `/api/shop/corrections/audit?entity=expense&id=${e1.id}`, undefined, 'web/1.0.0');
    expect(trail.body.events.map((e: any) => [e.action, e.summary])).toContainEqual(['legacy_refused', 'Delete was not applied; the record is unchanged']);

    // Acknowledging: only one's own refusals; afterwards the list is empty.
    const cashIds = cashier.body.refusals.map((r: any) => r.id);
    expect((await call(s, 'owner', 'POST', '/api/shop/corrections/legacy-refusals/ack', { ids: cashIds }, 'web/1.0.0')).body.acknowledged).toBe(0);
    const ownIds = owner.body.refusals.map((r: any) => r.id);
    expect((await call(s, 'owner', 'POST', '/api/shop/corrections/legacy-refusals/ack', { ids: ownIds }, 'web/1.0.0')).body.acknowledged).toBe(3);
    expect((await call(s, 'owner', 'GET', '/api/shop/corrections/legacy-refusals', undefined, 'web/1.0.0')).body.refusals).toEqual([]);
    expect((await call(s, 'cashier', 'GET', '/api/shop/corrections/legacy-refusals', undefined, 'web/1.0.0')).body.refusals).toHaveLength(2);
    await assertBooks(S.db, s.tenantId);
  });
});
