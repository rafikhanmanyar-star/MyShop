/**
 * Migration package — EXPORT on a real PostgreSQL (throwaway database only). The old shop is built through the real services.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, services, type Shop } from '../../corrections/test/kit.js';
import { buildOldShop, type OldShop } from './oldShop.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('migration package export (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-migexp-'));
  const shops: Shop[] = [];
  let old: OldShop;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    cwd = process.cwd();
    process.chdir(tmpRoot);
    S = await services();
    old = await buildOldShop(S, 'xo', path.join(tmpRoot, 'uploads'));
    shops.push(old.shop);
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const exportOld = async () => {
    const { getMigrationExportService } = await import('../migrationExport.js');
    return getMigrationExportService().exportPackage(old.shop.tenantId);
  };

  it('writes a self-describing package: manifest, hashes, data files, real picture files, an explicit image map', async () => {
    const { readPackage } = await import('../packageFormat.js');
    const out = await exportOld();
    expect(out.filename).toMatch(/^myshop-migration_.*\.zip$/);
    const p = readPackage(out.zip); // verifies every file's SHA-256, the content hash and the totals structure
    expect(p.manifest).toMatchObject({ format: 'myshop-migration', version: 1, source: { edition: 'simple' } });
    expect(p.skus).toHaveLength(8);
    expect(p.skus.find((s) => s.sku === old.sku.tea)).toMatchObject({ name: 'Tapal Danedar 190g', barcode: 'xo8961601', category: 'Beverages', subcategory: 'Tea', brand: 'Tapal', unit: 'pack', active: true });
    expect(p.skus.find((s) => s.sku === old.sku.old)?.active).toBe(false);

    // pictures: real files, hashed, mapped to their SKU; the shared picture is stored once; missing and cut-off ones are explicit
    const bySku = new Map(p.images.map((i) => [i.sku, i]));
    expect(bySku.get(old.sku.tea)).toMatchObject({ status: 'included', ext: 'jpg' });
    expect(bySku.get(old.sku.dup)?.file).toBe(bySku.get(old.sku.tea)?.file);
    expect(bySku.get(old.sku.milk)).toMatchObject({ status: 'included', ext: 'png' });
    expect(bySku.get(old.sku.soap)).toMatchObject({ status: 'missing' });
    expect(bySku.get(old.sku.cut)).toMatchObject({ status: 'corrupt' });
    expect(bySku.has(old.sku.nopic)).toBe(false);
    expect([...p.files.keys()].filter((n) => n.startsWith('images/')).length).toBe(2);
    for (const i of p.images.filter((x) => x.status === 'included')) expect(p.files.get(i.file!)!.length).toBe(i.bytes);
    // no old-PC path and no URL is carried anywhere in the data
    const text = ['data/skus.json', 'data/image-map.json'].map((n) => p.files.get(n)!.toString('utf8')).join('\n');
    expect(text).not.toMatch(/\/uploads\/|[A-Za-z]:\\|https?:\/\//);
  });

  it('carries stock, unit cost, batches (real and synthetic) and the totals; the SQL figures equal the package figures', async () => {
    const { parseDec } = await import('../decimal.js');
    const out = await exportOld();
    const { readPackage } = await import('../packageFormat.js');
    const p = readPackage(out.zip);
    const t = p.manifest.totals;
    const line = (sku: string, wh: string) => p.stock.find((l) => l.sku === sku && l.warehouse === wh)!;
    // tea: 40@280 (2099-06-30) + 60@310 (2099-12-31) bought, 15 sold from the first-expiring batch -> 25 + 60 = 85
    expect(line(old.sku.tea, 'MAIN')).toMatchObject({ onHand: '85.00', layers: 'batches' });
    const teaB = p.batches.filter((b) => b.sku === old.sku.tea).sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)));
    expect(teaB.map((b) => [b.remaining, b.cost, b.expiry, b.synthetic])).toEqual([['25.0000', '280.00', '2099-06-30', false], ['60.0000', '310.00', '2099-12-31', false]]);
    expect(Number(parseDec(teaB[0].received)) > Number(parseDec(teaB[0].remaining))).toBe(true); // received 40 is kept beside remaining 25
    // stock held without batches gets ONE synthetic batch per SKU and store, at the reported unit cost
    expect(line(old.sku.rice, 'MAIN')).toMatchObject({ onHand: '12.00', unitCost: '1200.00', layers: 'synthetic' });
    expect(line(old.sku.rice, 'UPPER')).toMatchObject({ onHand: '7.00', layers: 'synthetic' });
    expect(p.batches.filter((b) => b.synthetic).map((b) => [b.sku, b.warehouse, b.remaining, b.cost]).sort()).toEqual(
      [[old.sku.old, 'MAIN', '9.00', '40.00'], [old.sku.rice, 'UPPER', '7.00', '1200.00'], [old.sku.rice, 'MAIN', '12.00', '1200.00'], [old.sku.soap, 'MAIN', '20.00', '55.00']].sort()
    );
    // totals: reported value is the system's own figure (quantity x average cost, active items only), the batch-layer value is separate
    const sql = p.manifest.sourceSql!;
    expect(parseDec(t.reportedValue)).toBe(parseDec(sql.reportedValue));
    expect(parseDec(t.allItemsValue)).toBe(parseDec(sql.allItemsValue));
    expect(parseDec(t.totalQuantity)).toBe(parseDec(sql.totalQuantity));
    expect(parseDec(t.realBatchLayerValue)).toBe(parseDec(sql.batchLayerValue));
    expect(parseDec(t.allItemsValue)! - parseDec(t.reportedValue)!).toBe(parseDec('360')! * 1n); // the inactive item: 9 x 40
    expect(t).toMatchObject({ skuCount: 8, skuActiveCount: 7, imagesIncluded: 3, imagesMissing: 1, imagesCorrupt: 1, skusWithImages: 3, syntheticBatchCount: 4 });
    // the average cost really differs from the batch costs (so both values are carried and reported separately)
    expect(t.reportedValue).not.toBe(t.batchLayerValue);
  });

  it('is read-only and repeatable: the same content has the same content hash under a new package id; nothing in the shop changed', async () => {
    const counts = async () => (await S.db.query(
      `SELECT (SELECT COUNT(*) FROM shop_inventory_movements WHERE tenant_id = $1)::int AS m, (SELECT COUNT(*) FROM journal_entries WHERE tenant_id = $1)::int AS j,
              (SELECT COUNT(*) FROM inventory_batches WHERE tenant_id = $1)::int AS b, (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1)::int AS p,
              (SELECT COALESCE(SUM(quantity_on_hand), 0) FROM shop_inventory WHERE tenant_id = $1)::text AS q`, [old.shop.tenantId]))[0];
    const before = await counts();
    const a = await exportOld();
    const b = await exportOld();
    expect(a.manifest.packageId).not.toBe(b.manifest.packageId);
    // package id and time differ; the CONTENT is identical, so the content hash is the same (this is what flags a re-export)
    expect(a.manifest.contentHash).toBe(b.manifest.contentHash);
    expect(JSON.stringify(a.manifest.totals)).toBe(JSON.stringify(b.manifest.totals));
    expect(await counts()).toEqual(before);
  });
});
