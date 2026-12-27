/**
 * WP-17b rehearsal on the sales fixture (scripts/wp17/seed-sales-fixture.ts, written by the pre-17b code and
 * migrated to 092), T39. In Simple, as the owner from this computer: every return, then every sale, is previewed
 * and, when allowed, reversed and retried with the same key. For each one:
 *   - refused: its code and message, and nothing written;
 *   - reversed: the posted change of stock, cash and bank accounts, khata, sales, COGS and inventory GL equals
 *     the preview's before → after; every journal balances; the retry returns the same reversal and changes nothing;
 *   - every closed shift serves byte-identical figures throughout.
 * It mutates the fixture, so it runs only with WP17B_REHEARSAL=1 on a dedicated throwaway copy; the result table
 * is written to WP17B_REHEARSAL_OUT for the report.
 */
import * as fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { key, services } from './kit.js';
import { figures, rowCounts } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const TENANT = 'wp17b-sales-fixture';

describe.skipIf(!url || process.env.WP17B_REHEARSAL !== '1')('rehearsal on the 17b sales fixture (throwaway copy)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
  });
  afterAll(() => {
    process.env.MYSHOP_EDITION = edition;
  });

  it('T39: every return, then every sale — refused precisely, or reversed exactly as previewed; retry changes nothing; closed shifts unchanged', async () => {
    const bank = async (name: string) => (await S.db.query(`SELECT id FROM shop_bank_accounts WHERE tenant_id = $1 AND name = $2`, [TENANT, name]))[0].id;
    const s: any = { tenantId: TENANT, cashId: await bank('Cash drawer'), bankId: await bank('HBL') };
    const owner = { userId: `${TENANT}-owner`, role: 'admin', terminalId: null, remoteAddress: '127.0.0.1' };
    const closed = (await S.db.query(`SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND status = 'closed' ORDER BY opening_time`, [TENANT])).map((r: any) => r.id);
    expect(closed.length).toBeGreaterThan(0);
    const served = async () => JSON.stringify(await Promise.all(closed.map((id: string) => S.shifts.getShiftStats(TENANT, id))));
    const z0 = await served();

    const docs: { entity: 'sales_return' | 'sale'; id: string; ref: string }[] = [
      ...(await S.db.query(`SELECT id, return_number AS ref FROM shop_sales_returns WHERE tenant_id = $1 AND reverses_id IS NULL ORDER BY return_date, created_at, id`, [TENANT]))
        .map((r: any) => ({ entity: 'sales_return' as const, id: r.id, ref: r.ref })),
      ...(await S.db.query(`SELECT id, sale_number AS ref FROM shop_sales WHERE tenant_id = $1 AND reverses_id IS NULL ORDER BY created_at, id`, [TENANT]))
        .map((r: any) => ({ entity: 'sale' as const, id: r.id, ref: r.ref })),
    ];
    const table: any[] = [];
    for (const d of docs) {
      const c0 = await rowCounts(S.db, TENANT);
      const p = await S.engine.previewCorrection(TENANT, owner, { entity: d.entity, id: d.id, action: 'reverse' });
      if (p.blocking.length) {
        expect(await rowCounts(S.db, TENANT), `${d.ref}: a refused preview writes nothing`).toEqual(c0);
        table.push({ kind: d.entity, ref: d.ref, outcome: 'refused', code: p.blocking[0].code, text: p.blocking[0].text });
        continue;
      }
      const f0 = await figures(S.db, s);
      const k = key();
      const body = { entity: d.entity, id: d.id, action: 'reverse', reason: 'Rehearsal: reverse as entered', idempotencyKey: k, previewHash: p.previewHash };
      const r1 = await S.engine.submitCorrection(TENANT, owner, body);
      const f1 = await figures(S.db, s);
      // The posted change equals the preview's before → after, figure by figure.
      const eff = (re: RegExp) => p.preview.effects.filter((e: any) => re.test(e.label) && e.before != null && e.after != null);
      const sum = (re: RegExp) => Math.round(eff(re).reduce((a: number, e: any) => a + (e.after - e.before), 0) * 1000) / 1000;
      const d3 = (a: number, b: number) => Math.round((a - b) * 1000) / 1000;
      const checks: [string, number, number][] = [
        ['stock on hand', sum(/ · /), d3(f1.onHand, f0.onHand)],
        ['cash drawer', sum(/^Cash drawer/), d3(f1.cash, f0.cash)],
        ['bank HBL', sum(/^HBL/), d3(f1.bank, f0.bank)],
        ['khata', sum(/khata balance/i), d3(f1.khata, f0.khata)],
        ['sales GL', sum(/^Sales \(GL\)/), d3(-f1.gl.sales, -f0.gl.sales)],
        ['COGS GL', sum(/^Cost of goods sold/), d3(f1.gl.cogs, f0.gl.cogs)],
        ['inventory GL', sum(/^Inventory value/), d3(f1.gl.inventory, f0.gl.inventory)],
      ];
      // A figure the preview does not list must not move (sum() of no effects is 0).
      for (const [what, previewed, posted] of checks) expect(posted, `${d.ref}: ${what} posted = previewed`).toBeCloseTo(previewed, 2);
      const unbalanced = await S.db.query(
        `SELECT journal_entry_id FROM ledger_entries WHERE tenant_id = $1 GROUP BY journal_entry_id HAVING ABS(SUM(debit) - SUM(credit)) >= 0.005`,
        [TENANT]
      );
      expect(unbalanced, `${d.ref}: every journal balances`).toEqual([]);
      // Retry with the same key: the same reversal, nothing more written.
      const c1 = await rowCounts(S.db, TENANT);
      const r2 = await S.engine.submitCorrection(TENANT, owner, body);
      expect(r2.reversal?.id).toBe(r1.reversal?.id);
      expect(await rowCounts(S.db, TENANT)).toEqual(c1);
      expect(await figures(S.db, s)).toEqual(f1);
      expect(await served(), `${d.ref}: closed shifts unchanged`).toBe(z0);
      table.push({
        kind: d.entity, ref: d.ref, outcome: 'reversed', reversal: r1.reversal?.number,
        warnings: p.preview.warnings.map((w: any) => w.code),
        shift: p.preview.effects.find((e: any) => e.group === 'links')?.label ?? null,
        delta: Object.fromEntries(checks.map(([w, , posted]) => [w, posted])),
      });
    }
    expect(await served()).toBe(z0);
    const refused = table.filter((t) => t.outcome === 'refused').map((t) => `${t.ref}:${t.code}`);
    // The fixture's known defects are refused for manual review, never guessed at.
    expect(refused.some((x) => x.endsWith(':RETURN_KHATA_MISMATCH'))).toBe(true);
    expect(refused.some((x) => x.endsWith(':SPLIT_KHATA_LEGACY'))).toBe(true);
    expect(table.filter((t) => t.outcome === 'reversed').length).toBeGreaterThanOrEqual(8);
    if (process.env.WP17B_REHEARSAL_OUT) fs.writeFileSync(process.env.WP17B_REHEARSAL_OUT, JSON.stringify(table, null, 1));
  });
});
