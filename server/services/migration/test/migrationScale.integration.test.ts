/**
 * A shop of realistic size: 2,000 SKUs, 700 pictures (some shared), stock in two stores, batches for half of it. Export -> preview -> post ->
 * reconcile, all exact, in a reasonable time. Throwaway PostgreSQL only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, services, type Shop } from '../../corrections/test/kit.js';
import { jpeg } from './oldShop.js';

const url = process.env.TEST_DATABASE_URL;
const N = 2000;

describe.skipIf(!url)('migration package at scale (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-migscale-'));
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

  it(`${N} SKUs with pictures, two stores and half of the stock in batches: exact end to end`, async () => {
    const src = await createShop(S.db, 'sc-src');
    shops.push(src);
    const t = src.tenantId;
    const store2 = (await S.db.query(`INSERT INTO shop_warehouses (tenant_id, name, code) VALUES ($1, 'Upper', 'UPPER') RETURNING id`, [t]))[0].id;
    const pdir = path.join(tmpRoot, 'uploads', 'product');
    fs.mkdirSync(pdir, { recursive: true });
    for (let i = 0; i < 700; i++) fs.writeFileSync(path.join(pdir, `sc-${i}.jpg`), jpeg(i, 2000 + (i % 50)));
    await S.db.query(
      `INSERT INTO shop_products (id, tenant_id, name, sku, cost_price, retail_price, average_cost, image_url, is_active)
       SELECT 'scp-' || g, $1, 'Item ' || g, 'SC-' || lpad(g::text, 5, '0'), (g % 97) + 0.25, (g % 97) * 1.5 + 10, ((g % 97) + 0.5)::numeric(15,2),
              CASE WHEN g % 3 = 0 THEN '/uploads/product/sc-' || (g % 700) || '.jpg' END, (g % 41) <> 0
       FROM generate_series(1, ${N}) g`, [t]);
    await S.db.query(
      `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand)
       SELECT $1, 'scp-' || g, $2, (g % 23) + 1 FROM generate_series(1, ${N}) g WHERE g % 5 <> 0`, [t, src.warehouseId]);
    await S.db.query(
      `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand)
       SELECT $1, 'scp-' || g, $2, (g % 7) + 1 FROM generate_series(1, ${N}) g WHERE g % 4 = 0`, [t, store2]);
    // half of the main-store stock sits in two batches (different cost and expiry) that add up exactly
    await S.db.query(
      `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price)
       SELECT $1, 'scp-' || g, $2, 'BA-' || g, DATE '2099-01-01' + (g % 300), (g % 23) + 1 + 1, 1, (g % 97) + 0.1 FROM generate_series(1, ${N}) g WHERE g % 5 <> 0 AND g % 2 = 0`, [t, src.warehouseId]);
    await S.db.query(
      `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price)
       SELECT $1, 'scp-' || g, $2, 'BB-' || g, DATE '2099-06-01' + (g % 300), (g % 23) + 1, (g % 23), (g % 97) + 0.2 FROM generate_series(1, ${N}) g WHERE g % 5 <> 0 AND g % 2 = 0`, [t, src.warehouseId]);

    const { getMigrationService } = await import('../migrationService.js');
    const { stageBuffer } = await import('../migrationStaging.js');
    const { postPackage } = await import('../migrationPost.js');
    const time = async <T,>(label: string, fn: () => Promise<T>): Promise<[T, number]> => { const a = Date.now(); const r = await fn(); console.log(`SCALE ${label}: ${Date.now() - a} ms`); return [r, Date.now() - a]; };

    const [out, tExport] = await time('export', () => getMigrationService().exportPackage(t));
    console.log(`SCALE package: ${(out.zip.length / 1024).toFixed(0)} KB, ${JSON.stringify(out.manifest.counts)}`);
    expect(out.manifest.counts).toMatchObject({ skus: N, images: 666 });

    const dst = await createShop(S.db, 'sc-dst');
    shops.push(dst);
    const [pv, tPrev] = await time('preview', () => getMigrationService().preview(dst.tenantId, stageBuffer(dst.tenantId, out.zip)));
    // the batch fixture is deliberately 1 + (qty - 1)... check what the preview says before posting
    const codes = new Set(pv.analysis.review.map((r) => r.code));
    console.log('SCALE review codes:', [...codes].join(','), 'needsDecisions', pv.analysis.needsDecisions);
    expect(pv.analysis.blocks).toEqual([]);

    const [r, tPost] = await time('post', () =>
      postPackage(dst.tenantId, { id: dst.owner }, { stagingId: stageBuffer(dst.tenantId, out.zip), decisions: { reviewDefault: 'exclude' } }, { backup: async () => ({ filename: 'scale.dump' }), uploadsRoot: path.join(tmpRoot, 'uploads') }));
    expect(r.result).toBe('PASS');
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.counts.skusCreated).toBe(N);
    // every source quantity of an imported line is at the destination, SKU by SKU (a full outer comparison in SQL)
    const diff = await S.db.query(
      `WITH s AS (SELECT p.sku, w.code, i.quantity_on_hand q FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id JOIN shop_warehouses w ON w.id = i.warehouse_id WHERE i.tenant_id = $1 AND i.quantity_on_hand <> 0),
            d AS (SELECT p.sku, w.code, i.quantity_on_hand q FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id JOIN shop_warehouses w ON w.id = i.warehouse_id WHERE i.tenant_id = $2 AND i.quantity_on_hand <> 0)
       SELECT s.sku, s.code, s.q AS sq, d.q AS dq FROM s FULL JOIN d USING (sku, code) WHERE s.q IS DISTINCT FROM d.q`, [t, dst.tenantId]);
    const excluded = new Set(r.report.excluded.map((e) => `${e.sku}|${e.store}`));
    expect(diff.filter((x: any) => !excluded.has(`${x.sku}|${x.code}`))).toEqual([]);
    console.log(`SCALE excluded by decision: ${r.report.excluded.length}`);
    expect(tExport + tPrev + tPost).toBeLessThan(5 * 60_000);
  }, 600_000);
});
