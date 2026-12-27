/**
 * Manual journals (Accounting → New journal) really post, edit and delete on PostgreSQL, over the real routes,
 * with accounts.balance recomputed each time. Before this fix the balance refresh was invalid SQL on PostgreSQL
 * ("a2.type must appear in the GROUP BY clause"), so all three failed. Throwaway PostgreSQL only.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, services, Shop } from './kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('manual journals (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  const shops: Shop[] = [];
  const roleOf = { owner: 'admin', accountant: 'accountant' } as const;
  const call = async (s: Shop, who: keyof typeof roleOf, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      // UAT25 triage: the current client sends an Idempotency-Key with every money save (Simple requires it, 428 otherwise).
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(method === 'POST' ? { 'Idempotency-Key': `mj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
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
    app.use('/api/shop/accounting', (await import('../../../api/routes/accounting.js')).default);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
  });

  const balance = async (id: string) => Number((await S.db.query(`SELECT balance FROM accounts WHERE id = $1`, [id]))[0].balance);

  it('T30: post, edit and delete a manual journal — ledger lines, account balances and the books follow each step', async () => {
    const s = await createShop(S.db, 'wp17-mj');
    shops.push(s);
    const rent = await S.accounting.getOrCreateAccountByCode(s.tenantId, '81002', 'Rent Expense', 'Expense');
    const cash = await S.accounting.getOrCreateAccountByCode(s.tenantId, '11101', 'Cash on Hand', 'Asset');
    const lines = (amt: number) => [
      { accountId: rent, debit: amt, credit: 0 },
      { accountId: cash, debit: 0, credit: amt },
    ];

    const posted = await call(s, 'accountant', 'POST', '/api/shop/accounting/journal-entries', {
      date: '2026-09-26', reference: 'MJ-RENT', description: 'September rent', lines: lines(250),
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const id = posted.body.journalId as string;
    const row = (await S.db.query(`SELECT source_module, status, reference FROM journal_entries WHERE id = $1`, [id]))[0];
    expect(row).toEqual({ source_module: 'Manual', status: 'Posted', reference: 'MJ-RENT' });
    const le = await S.db.query(`SELECT account_id, debit, credit FROM ledger_entries WHERE journal_entry_id = $1 ORDER BY debit DESC`, [id]);
    expect(le.map((l: any) => [l.account_id, Number(l.debit), Number(l.credit)])).toEqual([[rent, 250, 0], [cash, 0, 250]]);
    expect(await balance(rent)).toBe(250);
    expect(await balance(cash)).toBe(-250);
    expect(await accountNet(S.db, s.tenantId, '81002')).toBe(250);
    await assertBooks(S.db, s.tenantId);

    // An accountant may post but not edit; the owner edits it.
    const denied = await call(s, 'accountant', 'PUT', `/api/shop/accounting/journal-entries/${id}`, {
      date: '2026-09-26', reference: 'MJ-RENT', description: 'x', lines: lines(400),
    });
    expect(denied.status).toBe(403);
    const edited = await call(s, 'owner', 'PUT', `/api/shop/accounting/journal-entries/${id}`, {
      date: '2026-09-26', reference: 'MJ-RENT', description: 'September rent (corrected)', lines: lines(400),
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await balance(rent)).toBe(400);
    expect(await balance(cash)).toBe(-400);
    await assertBooks(S.db, s.tenantId);

    // An unbalanced journal is refused with the reason (400, not a server error) and nothing is written.
    const before = await S.db.query(`SELECT COUNT(*)::int AS n FROM journal_entries WHERE tenant_id = $1`, [s.tenantId]);
    const bad = await call(s, 'accountant', 'POST', '/api/shop/accounting/journal-entries', {
      date: '2026-09-26', reference: 'MJ-BAD', description: 'x', lines: [{ accountId: rent, debit: 10, credit: 0 }],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/must balance/);
    expect(await S.db.query(`SELECT COUNT(*)::int AS n FROM journal_entries WHERE tenant_id = $1`, [s.tenantId])).toEqual(before);

    const del = await call(s, 'owner', 'DELETE', `/api/shop/accounting/journal-entries/${id}`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(await S.db.query(`SELECT id FROM journal_entries WHERE id = $1`, [id])).toEqual([]);
    expect(await balance(rent)).toBe(0);
    expect(await balance(cash)).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });
});
