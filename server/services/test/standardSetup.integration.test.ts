/**
 * UAT25 D-01 / D-02 (MD-01, MD-02, MD-03): a shop set up through the first-run wizard can record expenses and receive
 * money without any database fixture. Own empty database (setup only runs while no shop exists), real HTTP API.
 */
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_OPERATING_EXPENSE_CODES, EXCLUDED_FROM_AUTOMATIC_APPROVAL } from '../standardPosting.js';

const url = process.env.TEST_DATABASE_URL;
const EDITION = process.env.UAT25_EDITION === 'network' ? 'network' : 'simple'; // run once per offline edition
const dbName = `uat25_setup_${EDITION}_${Date.now()}`;

const wizard = {
  shop: { name: 'Synthetic Corner Store', phone: '0300-0000000', currency: 'PKR', timezone: 'Asia/Karachi' },
  admin: { name: 'Synthetic Owner', username: 'synowner', password: 'synthetic pass 42' },
  receipt: { paperWidth: '80' },
  device: { id: '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f6aa', name: 'COUNTER-1' },
};

describe.skipIf(!url)(`UAT25 D-01/D-02 (${EDITION}): a wizard-made shop has approved standard expense heads and a cash account`, () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let token = '';
  let tenantId = '';
  const saved = { db: process.env.DATABASE_URL, ed: process.env.MYSHOP_EDITION, secret: process.env.JWT_SECRET };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(method === 'POST' ? { 'idempotency-key': `uat25-${randomBytes(8).toString('hex')}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const q = async (sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    process.env.DATABASE_URL = u.toString();
    process.env.MYSHOP_EDITION = EDITION;
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);

  afterAll(async () => {
    server?.close();
    const { getDatabaseService } = await import('../databaseService.js');
    await (getDatabaseService() as any).close?.().catch?.(() => {});
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    for (const [k, v] of [['DATABASE_URL', saved.db], ['MYSHOP_EDITION', saved.ed], ['JWT_SECRET', saved.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  it('setup through the wizard API, then the owner signs in', async () => {
    expect((await api('POST', '/api/setup/initialize', wizard)).status).toBe(201);
    const login = await api('POST', '/api/auth/login', { username: 'synowner', password: 'synthetic pass 42', posClient: true });
    expect(login.status).toBe(200);
    token = login.body.token;
    tenantId = (await q('SELECT id FROM tenants'))[0].id;
  });

  it('MD-03: exactly the allowlisted standard operating expense accounts are eligible; excluded ones are not', async () => {
    const r = await api('GET', '/api/shop/accounting/accounts');
    expect(r.status).toBe(200);
    const eligible = r.body.filter((a: any) => a.expense_eligible).map((a: any) => a.code).sort();
    expect(eligible).toEqual([...STANDARD_OPERATING_EXPENSE_CODES].sort());
    for (const code of EXCLUDED_FROM_AUTOMATIC_APPROVAL) {
      expect(r.body.find((a: any) => a.code === code)?.expense_eligible).toBe(false);
    }
    const reviews = await q(`SELECT DISTINCT posting_review FROM accounts WHERE tenant_id=$1 AND posting_role='operating_expense'`, [tenantId]);
    expect(reviews).toEqual([{ posting_review: 'standard-allowlist:v1' }]);
  });

  it('MD-01: one zero-balance cash payment account linked to Cash on Hand, no journal, cashier can see it', async () => {
    const banks = await api('GET', '/api/shop/bank-accounts');
    expect(banks.status).toBe(200);
    expect(banks.body).toHaveLength(1);
    expect(banks.body[0]).toMatchObject({ name: 'Main Cash Account', account_type: 'Cash', chart_code: '11101', available: true, currency: 'PKR' });
    expect(Number(banks.body[0].balance)).toBe(0);
    expect(await q('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1', [tenantId])).toEqual([{ n: 0 }]);
    const payFrom = await api('GET', '/api/shop/accounting/pay-from-accounts');
    expect(payFrom.body.map((a: any) => a.code)).toEqual(['11101']);
  });

  it('MD-02: an optional bank account is added through the settings API and becomes a pay-from account', async () => {
    const created = await api('POST', '/api/shop/bank-accounts', { name: 'Synthetic Bank', account_type: 'Bank' });
    expect(created.status).toBe(201);
    const banks = await api('GET', '/api/shop/bank-accounts');
    expect(banks.body.map((b: any) => [b.name, b.account_type, b.chart_code]).sort()).toEqual([
      ['Main Cash Account', 'Cash', '11101'], ['Synthetic Bank', 'Bank', '11102'],
    ]);
    expect(banks.body.find((b: any) => b.name === 'Synthetic Bank').currency).toBe('PKR');
    const second = await api('POST', '/api/shop/bank-accounts', { name: 'Synthetic Bank 2', account_type: 'Bank' });
    expect(second.status).toBe(201);
    const third = await api('POST', '/api/shop/bank-accounts', { name: 'Synthetic Bank 3', account_type: 'Bank' });
    expect(third.status).toBe(201);
    const all = (await api('GET', '/api/shop/bank-accounts')).body;
    expect(all).toHaveLength(4);
    expect(new Set(all.map((b: any) => b.chart_code)).size).toBe(4); // every link is unique, so every one is usable
    expect(all.every((b: any) => b.available)).toBe(true);
    // 1.2.17: the till's Cash/Online/Split lists show the configured names, not the ledger leaf names.
    const payFrom = (await api('GET', '/api/shop/accounting/pay-from-accounts')).body;
    const byCode = Object.fromEntries(payFrom.map((a: any) => [a.code, [a.name, a.chart_name]]));
    expect(byCode['11101']).toEqual(['Main Cash Account', 'Cash on Hand']);
    expect(byCode['11102']).toEqual(['Synthetic Bank', 'Main Bank Account']);
    expect(byCode['11103']).toEqual(['Synthetic Bank 2', 'Secondary Bank Account']);
  });

  it('D-01: a bank-paid expense on a default category posts once, Dr expense Cr bank', async () => {
    const cats = await api('GET', '/api/shop/expenses/categories');
    expect(cats.status).toBe(200);
    const rent = cats.body.find((c: any) => c.name === 'Rent');
    expect(rent.accountCode).toBe('61002');
    const bank = (await api('GET', '/api/shop/bank-accounts')).body.find((b: any) => b.name === 'Synthetic Bank');
    const r = await api('POST', '/api/shop/expenses', {
      expenseDate: '2026-12-24', accountId: rent.accountId, categoryId: rent.id, amount: 1500, paymentAccountId: bank.id, paymentMethod: 'BANK', description: 'synthetic rent',
    });
    expect(r.status).toBe(201);
    const lines = await q(`SELECT a.code, l.debit::numeric d, l.credit::numeric c FROM ledger_entries l JOIN accounts a ON a.id=l.account_id
      WHERE l.tenant_id=$1 ORDER BY a.code`, [tenantId]);
    expect(lines.map((l: any) => [l.code, Number(l.d), Number(l.c)])).toEqual([['11102', 0, 1500], ['61002', 1500, 0]]);
  });

  it('D-01: an excluded account and a non-allowlisted account are refused with an explanation, nothing posted', async () => {
    const accounts = (await api('GET', '/api/shop/accounting/accounts')).body;
    const cogs = accounts.find((a: any) => a.code === '51001');
    const bank = (await api('GET', '/api/shop/bank-accounts')).body.find((b: any) => b.name === 'Synthetic Bank');
    const before = await q('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1', [tenantId]);
    const r = await api('POST', '/api/shop/expenses', { expenseDate: '2026-12-24', accountId: cogs.id, amount: 10, paymentAccountId: bank.id, paymentMethod: 'BANK' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'CHECK_MAPPING' });
    const other = accounts.find((a: any) => a.code === '81005');
    expect((await api('POST', '/api/shop/expenses/categories', { name: 'Synthetic misc', accountId: other.id })).status).toBe(409);
    expect(await q('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1', [tenantId])).toEqual(before);
  });

  it('D-01: a new category can be created on an approved head that has no default category, then used', async () => {
    const accounts = (await api('GET', '/api/shop/accounting/accounts')).body;
    const gas = accounts.find((a: any) => a.code === '61004');
    const cat = await api('POST', '/api/shop/expenses/categories', { name: 'Gas bill', accountId: gas.id });
    expect(cat.status).toBe(201);
    const bank = (await api('GET', '/api/shop/bank-accounts')).body.find((b: any) => b.name === 'Synthetic Bank');
    const r = await api('POST', '/api/shop/expenses', { expenseDate: '2026-12-24', accountId: gas.id, categoryId: cat.body.id, amount: 700, paymentAccountId: bank.id, paymentMethod: 'BANK' });
    expect(r.status).toBe(201);
  });

  it('D-01: a cash expense from the open day drawer posts Dr expense Cr Cash on Hand', async () => {
    if (EDITION === 'simple') expect((await api('POST', '/api/shop/day/open', { openingCash: 0 })).status).toBe(201);
    const cats = (await api('GET', '/api/shop/expenses/categories')).body;
    const sal = cats.find((c: any) => c.name === 'Salaries');
    const cash = (await api('GET', '/api/shop/bank-accounts')).body.find((b: any) => b.account_type === 'Cash');
    const r = await api('POST', '/api/shop/expenses', { expenseDate: '2026-12-24', accountId: sal.accountId, categoryId: sal.id, amount: 200, paymentAccountId: cash.id, paymentMethod: 'CASH' });
    expect(r.status).toBe(201);
    const [je] = await q(`SELECT journal_entry_id FROM expenses WHERE id=$1`, [r.body.id]);
    const lines = await q(`SELECT a.code, l.debit::numeric d, l.credit::numeric c FROM ledger_entries l JOIN accounts a ON a.id=l.account_id
      WHERE l.journal_entry_id=$1 ORDER BY a.code`, [je.journal_entry_id]);
    expect(lines.map((l: any) => [l.code, Number(l.d), Number(l.c)])).toEqual([['11101', 0, 200], ['61001', 200, 0]]);
    // 1.2.17 review B-1: the Cash flow report names the linked cash account by its configured name.
    const flow = await api('GET', '/api/shop/reports/data/financial/cash-flow?from=2026-12-01&to=2026-12-31');
    expect(flow.status).toBe(200);
    expect(flow.body.columns[1]).toBe('Linked cash account');
    expect(flow.body.rows.map((row: any[]) => [row[0], row[1]])).toEqual([['11101', 'Main Cash Account']]);
    // 1.2.17 review B-2: the expense error names the cash or bank account, not "pay-from".
    const none = await api('POST', '/api/shop/expenses', { expenseDate: '2026-12-24', accountId: sal.accountId, categoryId: sal.id, amount: 5, paymentMethod: 'CASH' });
    expect(none.status).toBe(400);
    expect(JSON.stringify(none.body)).toContain('Choose the cash or bank account the expense is paid from.');
  });

  it('MD-01: provisioning again (retry, reopened setup) creates no duplicate account and changes no review', async () => {
    const { getDatabaseService } = await import('../databaseService.js');
    const { provisionStandardPostingDefaults } = await import('../standardPosting.js');
    const before = await q(`SELECT id, posting_role, posting_review FROM accounts WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
    const again = await getDatabaseService().transaction((tx: any) => provisionStandardPostingDefaults(tx, tenantId));
    expect(again).toEqual({ approved: 0, cashAccountId: null });
    expect(await q(`SELECT id, posting_role, posting_review FROM accounts WHERE tenant_id=$1 ORDER BY id`, [tenantId])).toEqual(before);
    expect(await q(`SELECT count(*)::int n FROM shop_bank_accounts WHERE tenant_id=$1 AND account_type='Cash'`, [tenantId])).toEqual([{ n: 1 }]);
  });

  it('owner request: Miscellaneous (81005) is marked unusable, so entry and schedules do not offer it', async () => {
    const cats = (await api('GET', '/api/shop/expenses/categories')).body;
    expect(cats.find((c: any) => c.name === 'Miscellaneous')).toMatchObject({ accountCode: '81005', usable: false });
    expect(cats.filter((c: any) => c.usable).map((c: any) => c.accountCode).every((c: string) => STANDARD_OPERATING_EXPENSE_CODES.includes(c))).toBe(true);
  });

  it('MD-03: the owner or accountant approves an extra head with a note (audited); cost of sales and empty notes are refused', async () => {
    const accounts = (await api('GET', '/api/shop/accounting/accounts')).body;
    const id = (code: string) => accounts.find((a: any) => a.code === code).id;
    expect((await api('POST', `/api/shop/accounting/accounts/${id('81005')}/expense-approval`, { approve: true, note: '' })).status).toBe(400);
    const cogs = await api('POST', `/api/shop/accounting/accounts/${id('51001')}/expense-approval`, { approve: true, note: 'try cogs' });
    expect(cogs).toMatchObject({ status: 409, body: { code: 'CHECK_MAPPING' } });
    expect((await api('POST', `/api/shop/accounting/accounts/${id('51004')}/expense-approval`, { approve: true, note: 'try freight' })).status).toBe(409);
    expect((await api('POST', `/api/shop/accounting/accounts/${id('11101')}/expense-approval`, { approve: true, note: 'try cash' })).status).toBe(409);
    const ok = await api('POST', `/api/shop/accounting/accounts/${id('81005')}/expense-approval`, { approve: true, note: 'Accountant approved misc' });
    expect(ok.status).toBe(200);
    const cats = (await api('GET', '/api/shop/expenses/categories')).body;
    expect(cats.find((c: any) => c.name === 'Miscellaneous').usable).toBe(true);
    const audit = await q(`SELECT action, actor_role, reason FROM audit_log WHERE tenant_id=$1 AND entity='accounts' AND entity_id=$2`, [tenantId, id('81005')]);
    expect(audit).toEqual([{ action: 'expense_approval_granted', actor_role: 'admin', reason: 'Accountant approved misc' }]);
  });

  it('MD-03/MD-04: a withdrawn approval keeps its note, and provisioning never re-approves it', async () => {
    const accounts = (await api('GET', '/api/shop/accounting/accounts')).body;
    const gasId = accounts.find((a: any) => a.code === '61005').id;
    expect((await api('POST', `/api/shop/accounting/accounts/${gasId}/expense-approval`, { approve: false, note: 'Not used by this shop' })).status).toBe(200);
    const [row] = await q(`SELECT posting_role, posting_review FROM accounts WHERE id=$1`, [gasId]);
    expect(row.posting_role).toBeNull();
    expect(row.posting_review).toMatch(/^withdrawn by synowner \d{4}-\d{2}-\d{2}: Not used by this shop$/);
    const { getDatabaseService } = await import('../databaseService.js');
    const { provisionStandardPostingDefaults } = await import('../standardPosting.js');
    await getDatabaseService().transaction((tx: any) => provisionStandardPostingDefaults(tx, tenantId));
    expect((await q(`SELECT posting_role FROM accounts WHERE id=$1`, [gasId]))[0].posting_role).toBeNull();
  });
});
