/**
 * Found with the real shop (1.2.9 preview): batches that sit on a store whose stock count is 0 (or that has no stock row) were dropped by the
 * exporter, so its own SQL-versus-package check refused to write the package. They are real source data: they must be carried and shown.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, services, type Shop } from '../../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('migration export: batches on a store with no stock count (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-migedge-'));
  const shops: Shop[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    cwd = process.cwd();
    process.chdir(tmpRoot);
    S = await services();
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  it('a batch whose store has on-hand 0, and a batch with no stock row at all, are exported (not dropped), flagged, and the exact totals still match', async () => {
    const shop = await createShop(S.db, 'ee');
    shops.push(shop);
    const t = shop.tenantId;
    const mk = async (sku: string) => (await S.shop.createProduct(t, { name: sku, sku, cost_price: 10, retail_price: 15 }) as any).id as string;
    const a = await mk('EE-A'); // batched, normal
    const b = await mk('EE-B'); // stock count 0 but a live batch of 3
    const c = await mk('EE-C'); // no stock row at all in the second store, a live batch of 2
    const store2 = (await S.db.query(`INSERT INTO shop_warehouses (tenant_id, name, code) VALUES ($1, 'Upper', 'UPPER') RETURNING id`, [t]))[0].id;
    const batch = (p: string, wh: string, no: string, rem: number, cost: number) =>
      S.db.query(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price) VALUES ($1, $2, $3, $4, '2099-01-01', $5, $5, $6)`, [t, p, wh, no, rem, cost]);
    await S.db.query(`UPDATE shop_inventory SET quantity_on_hand = 5 WHERE tenant_id = $1 AND product_id = $2`, [t, a]);
    await batch(a, shop.warehouseId, 'A1', 5, 10);
    await S.db.query(`UPDATE shop_inventory SET quantity_on_hand = 0 WHERE tenant_id = $1 AND product_id = $2`, [t, b]);
    await batch(b, shop.warehouseId, 'B1', 3, 11.5);
    await batch(c, store2, 'C1', 2, 7);

    const { getMigrationService } = await import('../migrationService.js');
    const { readPackage } = await import('../packageFormat.js');
    const out = await getMigrationService().exportPackage(t); // used to throw: "the batch-layer value ... differ"
    const p = readPackage(out.zip);
    const lines = new Map(p.stock.map((l) => [`${l.sku}|${l.warehouse}`, l]));
    expect(lines.get('EE-A|MAIN')).toMatchObject({ onHand: '5.00', layers: 'batches' });
    expect(lines.get('EE-B|MAIN')).toMatchObject({ onHand: '0.00', layers: 'mismatch' });
    expect(lines.get('EE-C|UPPER')).toMatchObject({ onHand: '0.00', layers: 'mismatch' });
    expect(p.batches.map((x) => x.batchNo).sort()).toEqual(['A1', 'B1', 'C1']);
    expect(p.manifest.totals).toMatchObject({ totalQuantity: '5', batchCount: 3, batchQuantity: '10', realBatchLayerValue: '50+34.5+14'.split('+').reduce((x, y) => x + Number(y), 0) + '' });

    // the preview shows them as review lines that can only be excluded; the batch-layer figure is still reproduced exactly
    const dst = await createShop(S.db, 'ee-dst');
    shops.push(dst);
    const { stageBuffer } = await import('../migrationStaging.js');
    const pv = await getMigrationService().preview(dst.tenantId, stageBuffer(dst.tenantId, out.zip));
    expect(pv.analysis.blocks).toEqual([]);
    expect(pv.analysis.totalsMatchManifest).toBe(true);
    const mism = pv.analysis.review.filter((r) => r.code === 'BATCH_REBUILD').map((r) => `${r.sku}|${r.warehouse}`).sort();
    expect(mism).toEqual(['EE-B|MAIN', 'EE-C|UPPER']);
    // the stock count (0) is authoritative: the stale batches are rebuilt to 0 after an explicit acknowledgement (they may still be excluded by name)
    expect(pv.analysis.review.every((r) => r.options?.join() === 'import,exclude')).toBe(true);
    expect(pv.analysis.acknowledgements).toEqual([{ key: 'acknowledgeBatchRebuild', label: 'Rebuild stale batches to match source stock count', count: 2 }]);
    expect(pv.analysis.normalization).toMatchObject({ linesAffected: 2, byKind: { zero: 2 }, excessUnits: '5', originalLayerValue: '98.5', normalizedLayerValue: '50', difference: '-48.5' });
  });
});
