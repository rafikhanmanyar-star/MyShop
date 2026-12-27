/**
 * UAT25 D-01 / D-02 upgrade (MD-04): migration 117 on shops made before it (the 1.2.15-uat / migration-116 state:
 * standard chart, no posting approvals). Approves only unchanged allowlisted heads, adds the cash account only to shops
 * with no payment account, preserves custom, inactive, withdrawn and accountant-reviewed accounts, posts nothing, and
 * is idempotent on a repeated upgrade. Own empty database.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_OPERATING_EXPENSE_CODES } from '../standardPosting.js';

const url = process.env.TEST_DATABASE_URL;
const dbName = `uat25_upgrade_${Date.now()}`;
const MIG = '117-standard-posting-defaults.sql';

describe.skipIf(!url)('UAT25 MD-04: upgrade backfill (migration 117)', () => {
  let admin: pg.Client;
  let db: any;
  const saved = { db: process.env.DATABASE_URL, ed: process.env.MYSHOP_EDITION };
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const legacy = async (id: string) => {
    await q(`INSERT INTO tenants (id, name, email) VALUES ($1, $1, $2)`, [id, `${id}@example.invalid`]);
    await q(`INSERT INTO shop_settings (tenant_id, currency) VALUES ($1, 'PKR')`, [id]);
    const { getCoaSeedService } = await import('../coaSeedService.js');
    await getCoaSeedService().seedDefaultChartOfAccounts(id); // seeding alone = the pre-117 state
  };
  const acc = async (t: string, code: string) => (await q(`SELECT * FROM accounts WHERE tenant_id=$1 AND code=$2`, [t, code]))[0];
  const snapshot = async () => ({
    accounts: await q(`SELECT tenant_id, id, code, name, is_active, posting_role, posting_review, balance FROM accounts ORDER BY tenant_id, code, id`),
    banks: await q(`SELECT tenant_id, id, name, account_type, chart_account_id, is_active, balance FROM shop_bank_accounts ORDER BY tenant_id, id`),
    journals: (await q(`SELECT count(*)::int n FROM journal_entries`))[0].n,
    ledger: (await q(`SELECT count(*)::int n, COALESCE(sum(debit),0)::text d, COALESCE(sum(credit),0)::text c FROM ledger_entries`))[0],
  });
  const upgrade = async () => {
    await q(`DELETE FROM schema_migrations WHERE name=$1`, [MIG]);
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
  };

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    process.env.DATABASE_URL = u.toString();
    process.env.MYSHOP_EDITION = 'simple';
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    db = (await import('../databaseService.js')).getDatabaseService();

    // A: untouched pre-117 shop, no payment account.
    await legacy('up-a');
    // B: shop with its own cash and bank accounts and posted history.
    await legacy('up-b');
    const cash = await acc('up-b', '11101');
    const bank = await acc('up-b', '11102');
    await q(`INSERT INTO shop_bank_accounts (tenant_id, name, account_type, chart_account_id, balance) VALUES ('up-b','Till','Cash',$1,700),('up-b','Synthetic Bank','Bank',$2,5000)`, [cash.id, bank.id]);
    const je = await q(`INSERT INTO journal_entries (tenant_id, reference, description) VALUES ('up-b','UP-B-1','synthetic opening') RETURNING id`);
    const eq = await acc('up-b', '31001') ?? (await q(`SELECT * FROM accounts WHERE tenant_id='up-b' AND type='Equity' AND level=4 ORDER BY code LIMIT 1`))[0];
    await q(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ('up-b',$1,$2,5000,0),('up-b',$1,$3,0,5000)`, [je[0].id, bank.id, eq.id]);
    // C: custom and deliberate states the backfill must not touch.
    await legacy('up-c');
    await q(`UPDATE accounts SET name='Shop Rent (custom)' WHERE tenant_id='up-c' AND code='61002'`);
    await q(`UPDATE accounts SET is_active=false WHERE tenant_id='up-c' AND code='61003'`);
    await q(`UPDATE accounts SET posting_review='withdrawn by accountant 2026-12-01: not used' WHERE tenant_id='up-c' AND code='61004'`);
    await q(`UPDATE accounts SET posting_role='operating_expense', posting_review='accountant reviewed 2026-12-01' WHERE tenant_id='up-c' AND code='61005'`);
    await q(`UPDATE accounts SET posting_role='operating_expense', posting_review='accountant reviewed 2026-12-01' WHERE tenant_id='up-c' AND code='81001'`);
    // D: deliberately deactivated cash account only.
    await legacy('up-d');
    await q(`INSERT INTO shop_bank_accounts (tenant_id, name, account_type, chart_account_id, is_active) VALUES ('up-d','Old till','Cash',$1,false)`, [(await acc('up-d', '11101')).id]);
    // E (UAT26 N-2): a bank account only, no cash account.
    await legacy('up-e');
    await q(`INSERT INTO shop_bank_accounts (tenant_id, name, account_type, chart_account_id, balance) VALUES ('up-e','Only Bank','Bank',$1,900)`, [(await acc('up-e', '11102')).id]);
  }, 180_000);

  afterAll(async () => {
    await db?.close?.().catch?.(() => {});
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    for (const [k, v] of [['DATABASE_URL', saved.db], ['MYSHOP_EDITION', saved.ed]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  let before: any;
  it('pre-117 state reproduces D-01/D-02: no approved heads, shop A has no payment account', async () => {
    expect((await q(`SELECT count(*)::int n FROM accounts WHERE posting_role IS NOT NULL AND tenant_id IN ('up-a','up-b','up-d')`))[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM shop_bank_accounts WHERE tenant_id='up-a'`))[0].n).toBe(0);
    before = await snapshot();
  });

  it('upgrade approves exactly the unchanged allowlisted heads and adds cash only where there is no cash account', async () => {
    await upgrade();
    const approved = async (t: string) => (await q(`SELECT code FROM accounts WHERE tenant_id=$1 AND posting_role='operating_expense' ORDER BY code`, [t])).map((r: any) => r.code);
    expect(await approved('up-a')).toEqual([...STANDARD_OPERATING_EXPENSE_CODES].sort());
    expect(await approved('up-b')).toEqual([...STANDARD_OPERATING_EXPENSE_CODES].sort());
    // C: 61002 renamed, 61003 inactive, 61004 withdrawn stay unapproved; 61005 and 81001 keep the accountant's review.
    expect(await approved('up-c')).toEqual([...STANDARD_OPERATING_EXPENSE_CODES].filter(c => !['61002', '61003', '61004'].includes(c)).concat('81001').sort());
    expect((await acc('up-c', '61004')).posting_review).toBe('withdrawn by accountant 2026-12-01: not used');
    expect((await acc('up-c', '61005')).posting_review).toBe('accountant reviewed 2026-12-01');
    expect((await acc('up-c', '61002')).posting_role).toBeNull();
    // Cash account: A and C (no payment accounts) and E (bank only) get one; B (own cash) and D (deactivated cash) do not.
    const banks = await q(`SELECT tenant_id, name, account_type, balance::numeric b FROM shop_bank_accounts ORDER BY tenant_id, name`);
    expect(banks.map((b: any) => [b.tenant_id, b.name, b.account_type, Number(b.b)])).toEqual([
      ['up-a', 'Main Cash Account', 'Cash', 0],
      ['up-b', 'Synthetic Bank', 'Bank', 5000],
      ['up-b', 'Till', 'Cash', 700],
      ['up-c', 'Main Cash Account', 'Cash', 0],
      ['up-d', 'Old till', 'Cash', 0],
      ['up-e', 'Main Cash Account', 'Cash', 0],
      ['up-e', 'Only Bank', 'Bank', 900],
    ]);
  });

  it('upgrade posts nothing and keeps every account id, balance, payment account and journal', async () => {
    const after = await snapshot();
    expect(after.journals).toBe(before.journals);
    expect(after.ledger).toEqual(before.ledger);
    expect(after.accounts.map((a: any) => [a.id, a.code, a.name, a.is_active, String(a.balance)]))
      .toEqual(before.accounts.map((a: any) => [a.id, a.code, a.name, a.is_active, String(a.balance)]));
    for (const b of before.banks) expect(after.banks).toContainEqual(b);
  });

  it('a repeated upgrade (migration replayed, restart) changes nothing', async () => {
    const once = await snapshot();
    await upgrade();
    await upgrade();
    expect(await snapshot()).toEqual(once);
  });

  it('after upgrade shop B records a bank-paid expense (refused before the fix)', async () => {
    const { getExpenseService } = await import('../expenseService.js');
    const ex = getExpenseService();
    const cats = await ex.getCategories('up-b');
    const rent = cats.find((c: any) => c.name === 'Rent');
    expect(rent.usable).toBe(true);
    expect(cats.find((c: any) => c.name === 'Miscellaneous').usable).toBe(false); // 81005 awaits the accountant
    const bank = (await q(`SELECT id FROM shop_bank_accounts WHERE tenant_id='up-b' AND account_type='Bank'`))[0];
    const r = await ex.createExpense('up-b', { expenseDate: '2026-12-24', accountId: rent.accountId, categoryId: rent.id, amount: 1000, paymentAccountId: bank.id, paymentMethod: 'BANK' });
    expect(r.id).toBeTruthy();
  });
});
