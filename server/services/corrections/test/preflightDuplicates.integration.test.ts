import {mapSyntheticExpenses} from './kit.js';
/**
 * Release preflight, possible duplicate offline expenses (scripts/wp17/preflight-duplicates.ts). Candidates are
 * identical expenses of one tenant created within 60 s of each other, correction rows excluded; they are listed
 * with their evidence for a person to review. Read-only: the audit runs in a READ ONLY transaction and nothing
 * changes. Throwaway PostgreSQL only.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { correct, counts, createShop, dropShop, services, Shop } from './kit.js';
import { duplicateExpenseAudit, duplicateExpenseMarkdown, WINDOW_SECONDS } from '../../../scripts/wp17/preflight-duplicates.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('preflight: possible duplicate offline expenses (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  async function audit(tenantId: string) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN TRANSACTION READ ONLY');
      const r = await duplicateExpenseAudit(async (sql, p = []) => (await c.query(sql, p as any[])).rows, tenantId);
      await c.query('ROLLBACK');
      return r;
    } finally {
      await c.end();
    }
  }

  it('the old queue pattern is found (two and three identical expenses seconds apart); a later re-entry, a different description, other tenants and correction rows are not; nothing is written', async () => {
    const s = await createShop(S.db, 'cb2-dups');
    const other = await createShop(S.db, 'cb2-dups-other');
    shops.push(s, other);
    for (const x of [s, other]) await mapSyntheticExpenses(S,x.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
    const exp = (x: Shop, amount: number, description: string, a = acc) =>
      S.expenses.createExpense(x.tenantId, { expenseDate: '2026-09-27', accountId: a, amount, paymentAccountId: x.cashId, description, createdBy: x.owner });
    // What the old bundle's double send leaves: the same queued payload posted twice (and a triple), ms apart.
    const a1 = await exp(s, 222, 'Tea for staff');
    const a2 = await exp(s, 222, 'Tea for staff');
    const b1 = await exp(s, 75, 'Courier');
    const b2 = await exp(s, 75, 'Courier');
    const b3 = await exp(s, 75, 'Courier');
    // Not candidates: identical but entered again 10 minutes later; same amount, other description; a reversal row.
    const later = await exp(s, 222, 'Tea for staff');
    await S.db.query(`UPDATE expenses SET created_at = created_at + interval '10 minutes' WHERE id = $1`, [later.id]);
    await exp(s, 222, 'Milk');
    const r1 = await exp(s, 500, 'Rent share');
    await correct(S.engine, s, 'owner', 'expense', r1.id, 'reverse'); // its reversal copies the fields, negated
    // Another tenant with the same payload is never grouped with this one.
    const otherAcc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1`, [other.tenantId]))[0].id;
    await exp(other, 222, 'Tea for staff', otherAcc);

    const c0 = await counts(S.db, s.tenantId);
    const d = await audit(s.tenantId);
    expect(await counts(S.db, s.tenantId)).toEqual(c0);
    expect(d.windowSeconds).toBe(WINDOW_SECONDS);
    const ids = d.groups.map((g) => g.rows.map((r) => r.id).sort());
    expect(ids).toEqual(expect.arrayContaining([[a1.id, a2.id].sort(), [b1.id, b2.id, b3.id].sort()]));
    expect(d.groups).toHaveLength(2);
    expect(d.totals).toEqual({ groups: 2, rows: 5, extraRows: 3, extraAmount: 222 + 75 + 75 });
    const g = d.groups.find((x) => x.amount === 222)!;
    expect(g).toMatchObject({ tenantId: s.tenantId, expenseDate: '2026-09-27', description: 'Tea for staff' });
    expect(g.paymentAccount).toBeTruthy(); // the cash/bank account's name
    expect(g.rows[0].gapSeconds).toBeNull();
    expect(g.rows[1].gapSeconds).toBeLessThan(WINDOW_SECONDS);
    expect(g.rows.every((r) => r.journalEntryId && r.journalReference && /^owner/.test(r.createdBy ?? '') && r.correctionStatus === null)).toBe(true);
    expect(g.rows.map((r) => r.id)).not.toContain(later.id);
    const md = duplicateExpenseMarkdown(d).join('\n');
    expect(md).toMatch(/Possible duplicate offline expenses \(for review; nothing changed\)/);
    expect(md).toMatch(/A candidate is not established as a duplicate/);
    expect(md).toContain(a2.id);

    // Once someone reverses one of a pair through Corrections, the pair is still shown, with that status.
    await correct(S.engine, s, 'owner', 'expense', a2.id, 'reverse');
    const after = await audit(s.tenantId);
    const pair = after.groups.find((x) => x.amount === 222)!;
    expect(pair.rows.map((r) => [r.id, r.correctionStatus])).toEqual([[a1.id, null], [a2.id, 'reversed']]);
    // All tenants at once (the preflight without --tenant) includes both shops' candidates only where they exist.
    expect((await audit(other.tenantId)).groups).toEqual([]);
  });
});
