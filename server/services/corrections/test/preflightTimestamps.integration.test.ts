/**
 * Release preflight, timestamp section (scripts/wp17/preflight-timestamps.ts): a month with pair evidence at the
 * storage zone's offset is established; a pair at another offset marks its month contradicted; a month with no
 * pair is not established. Read-only: nothing is converted. Throwaway PostgreSQL only.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { counts, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { returnLines, sellLines } from './saleKit.js';
import { timestampAudit } from '../../../scripts/wp17/preflight-timestamps.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('preflight: stored-time zone evidence (real PostgreSQL)', () => {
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
      const r = await timestampAudit(async (sql, p = []) => (await c.query(sql, p as any[])).rows, tenantId);
      await c.query('ROLLBACK');
      return r;
    } finally {
      await c.end();
    }
  }

  it('established, contradicted and not-established months are told apart; nothing is written', async () => {
    const s = await createShop(S.db, 'wp17b-tsaudit');
    shops.push(s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 2, 150]]);
    await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 1]], 'PARTIAL');
    let a = await audit(s.tenantId);
    const month = a.months.find((m) => m.table === 'shop_sales')!.month;
    expect(a.months.filter((m) => m.month === month).every((m) => m.status === 'established')).toBe(true);
    expect(a.totals.contradicted).toBe(0);
    expect(a.evidence.every((e) => e.otherOffset === 0)).toBe(true);

    // An older sale in a month with no evidence: its zone cannot be established.
    const old = await sellLines(S.shop, s, [[p, 1, 150]]);
    await S.db.query(`UPDATE shop_sales SET created_at = created_at - INTERVAL '400 days' WHERE id = $1`, [old]);
    a = await audit(s.tenantId);
    expect(a.months.find((m) => m.table === 'shop_sales' && m.status === 'not established')).toMatchObject({ rows: 1 });

    // A return journal written two hours off the storage zone (as after a PC zone change): the month is contradicted.
    await S.db.query(`UPDATE journal_entries SET created_at = created_at + INTERVAL '2 hours' WHERE tenant_id = $1 AND source_module = 'SALES_RETURN'`, [s.tenantId]);
    const c0 = await counts(S.db, s.tenantId);
    a = await audit(s.tenantId);
    expect(await counts(S.db, s.tenantId)).toEqual(c0); // the audit itself writes nothing
    expect(a.evidence.find((e) => e.evidence === 'sales return / journal')).toMatchObject({ otherOffset: 1 });
    expect(a.months.filter((m) => m.month === month).every((m) => m.status === 'contradicted')).toBe(true);
    expect(a.totals.contradicted).toBeGreaterThan(0);
  });
});
