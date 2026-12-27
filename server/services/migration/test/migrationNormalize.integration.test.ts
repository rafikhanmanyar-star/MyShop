/**
 * 1.2.10: the owner's decisions after the real-shop preview, end to end on a real PostgreSQL:
 *   - the stock count is authoritative: stale batches are rebuilt to it (FEFO), stock 0 keeps no positive batch, a shortfall gets one identified batch
 *   - negative stock is preserved exactly (movement, counter, value effect); no negative batch is ever invented
 *   - duplicate barcodes are flagged and preserved only after an explicit acknowledgement
 *   - the three acknowledgements are required, worded exactly, and the stored decisions say so
 *   - the official reported inventory value is unchanged by the rebuild; the original and the normalized batch-layer values are both reported
 *   - pictures: an absolute web address of the shop's own pictures and an AVIF picture are carried; no web address survives
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, services, type Shop } from '../../corrections/test/kit.js';
import { jpeg } from './oldShop.js';

const url = process.env.TEST_DATABASE_URL;
const box = (type: string, payload: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + payload.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, payload]); };
const avif = () => Buffer.concat([box('ftyp', Buffer.concat([Buffer.from('avif'), Buffer.alloc(4), Buffer.from('avifmif1')])), box('meta', Buffer.alloc(24, 3)), box('mdat', Buffer.alloc(60, 4))]);
const LABELS = ['Rebuild stale batches to match source stock count', 'Preserve source negative stock as-is', 'Preserve duplicate source barcodes'];

describe.skipIf(!url)('1.2.10 owner decisions: batch rebuild, negative stock, duplicate barcodes, pictures (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-mignorm-'));
  const shops: Shop[] = [];
  let src: Shop;
  let zip: Buffer;
  let manifest: any;
  let M: typeof import('../migrationService.js');
  let St: typeof import('../migrationStaging.js');
  let Post: typeof import('../migrationPost.js');
  const uploads = () => path.join(tmpRoot, 'uploads');
  const sku = { trim: 'NM-TRIM', zero: 'NM-ZERO', neg: 'NM-NEG', short: 'NM-SHORT', ok: 'NM-OK', d1: 'NM-DUP1', d2: 'NM-DUP2', abs: 'NM-ABS', avif: 'NM-AVIF' };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    cwd = process.cwd();
    process.chdir(tmpRoot);
    S = await services();
    M = await import('../migrationService.js');
    St = await import('../migrationStaging.js');
    Post = await import('../migrationPost.js');
    fs.mkdirSync(path.join(uploads(), 'product'), { recursive: true });
    fs.writeFileSync(path.join(uploads(), 'product', 'abs.jpg'), jpeg(9));
    fs.writeFileSync(path.join(uploads(), 'product', 'pic.avif'), avif());

    src = await createShop(S.db, 'nm-src');
    shops.push(src);
    const t = src.tenantId;
    const mk = async (code: string, cost: number, extra: Record<string, unknown> = {}) =>
      (await S.shop.createProduct(t, { name: code, sku: code, cost_price: cost, retail_price: cost * 2, ...extra }) as any).id as string;
    const id = {
      trim: await mk(sku.trim, 2), zero: await mk(sku.zero, 5), neg: await mk(sku.neg, 8), short: await mk(sku.short, 10), ok: await mk(sku.ok, 4),
      d1: await mk(sku.d1, 1, { barcode: '999111' }), d2: await mk(sku.d2, 1, { barcode: '999111' }),
    };
    await mk(sku.abs, 1);
    await mk(sku.avif, 1);
    // the shop's own pictures, referenced the way the old Cloud rows did: an absolute web address, and a plain path
    await S.db.query(`UPDATE shop_products SET image_url = 'https://old-shop.example.onrender.com/uploads/product/abs.jpg' WHERE tenant_id = $1 AND sku = $2`, [t, sku.abs]);
    await S.db.query(`UPDATE shop_products SET image_url = '/uploads/product/pic.avif' WHERE tenant_id = $1 AND sku = $2`, [t, sku.avif]);
    const stock = (p: string, q: number) => S.db.query(`UPDATE shop_inventory SET quantity_on_hand = $3 WHERE tenant_id = $1 AND product_id = $2`, [t, p, q]);
    const batch = (p: string, no: string, rem: number, cost: number, expiry: string | null) =>
      S.db.query(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price) VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`, [t, p, src.warehouseId, no, expiry, rem, cost]);
    await stock(id.trim, 12); await batch(id.trim, 'A', 10, 3, '2099-06-30'); await batch(id.trim, 'B', 5, 2.5, '2099-01-31'); await batch(id.trim, 'C', 7, 1, null); // 22 vs 12: excess 10
    await stock(id.zero, 0); await batch(id.zero, 'Z', 4, 5, '2099-03-01'); // stock 0, stale 4
    await stock(id.neg, -3); await batch(id.neg, 'N', 2, 8, null); // negative, stale positive batch
    await stock(id.short, 5); await batch(id.short, 'S', 3, 9, '2099-01-01'); // 3 vs 5: shortfall 2
    await stock(id.ok, 6); await batch(id.ok, 'K', 6, 4, '2099-01-01'); // fine
    const out = await M.getMigrationService().exportPackage(t);
    zip = out.zip;
    manifest = out.manifest;
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const newDest = async (tag: string) => { const s = await createShop(S.db, `nm-d-${tag}`); shops.push(s); return s; };
  const backup = async () => ({ filename: 'nm.dump' });
  const post = (s: Shop, decisions: any) => Post.postPackage(s.tenantId, { id: s.owner }, { stagingId: St.stageBuffer(s.tenantId, zip), decisions }, { backup, uploadsRoot: uploads() });
  const ALL = { acknowledgeBatchRebuild: true, acknowledgeNegativeStock: true, acknowledgeDuplicateBarcodes: true };

  it('PICTURES: the absolute web address and the AVIF are carried as real files; no web address is in the package', async () => {
    const { readPackage } = await import('../packageFormat.js');
    const p = readPackage(zip);
    const im = new Map(p.images.map((i) => [i.sku, i]));
    expect(im.get(sku.abs)).toMatchObject({ status: 'included', ext: 'jpg' });
    expect(im.get(sku.avif)).toMatchObject({ status: 'included', ext: 'avif' });
    expect(manifest.totals).toMatchObject({ imagesIncluded: 2, imagesMissing: 0, imagesCorrupt: 0 });
    const text = ['data/skus.json', 'data/image-map.json'].map((n) => p.files.get(n)!.toString('utf8')).join('\n');
    expect(text).not.toMatch(/https?:|onrender|example\.com/);
  });

  it('PREVIEW shows the rebuild, the negative position and the duplicate barcodes with every figure, and names the three acknowledgements', async () => {
    const dst = await newDest('pv');
    const pv = await M.getMigrationService().preview(dst.tenantId, St.stageBuffer(dst.tenantId, zip));
    const a = pv.analysis;
    expect(a.blocks).toEqual([]);
    expect(a.canPost).toBe(true);
    expect(a.acknowledgements.map((x) => [x.label, x.count])).toEqual([[LABELS[0], 3], [LABELS[1], 1], [LABELS[2], 1]]);
    const row = (code: string) => a.normalization.rows.find((r) => r.sku === code)!;
    expect(row(sku.trim)).toMatchObject({ kind: 'trim', stock: '12', originalBatchQty: '22', difference: '10', normalizedBatchQty: '12', batchesAffected: 2 });
    expect(row(sku.trim).affected).toEqual([{ batchNo: 'B', before: '5', after: '0' }, { batchNo: 'A', before: '10', after: '5' }]); // earliest expiry first
    expect(row(sku.zero)).toMatchObject({ kind: 'zero', stock: '0', originalBatchQty: '4', normalizedBatchQty: '0' });
    expect(row(sku.short)).toMatchObject({ kind: 'shortfall', stock: '5', originalBatchQty: '3', difference: '-2', normalizedBatchQty: '5', batchesAffected: 1 });
    expect(row(sku.neg)).toMatchObject({ kind: 'negative', stock: '-3', originalBatchQty: '2', normalizedBatchQty: '0' });
    expect(a.normalization).toMatchObject({ linesAffected: 4, excessUnits: '16', shortfallUnits: '2', originalLayerValue: '136.5', normalizedLayerValue: '93', difference: '-43.5' });
    expect(a.negativeStock).toEqual([{ sku: sku.neg, store: 'MAIN', quantity: '-3', unitCost: '8', valueEffect: '-24', staleBatchQty: '2' }]);
    expect(a.duplicateBarcodes).toEqual([{ barcode: '999111', skus: [sku.d1, sku.d2] }]);
    expect(a.review.some((r) => r.code === 'DUPLICATE_BARCODE' && r.skus?.length === 2)).toBe(true);
    expect(a.needsDecisions).toBe(0); // nothing else needs a decision: the three kinds are settled by their acknowledgements
    // the official numbers are the source's: the rebuild changes none of them
    expect(a.totals).toMatchObject({ totalQuantity: '20', reportedValue: '74', batchLayerValue: '136.5' });
    expect(manifest.sourceSql.reportedValue.replace(/\.?0+$/, '')).toBe('74');
  });

  it('NOTHING POSTS without the exact acknowledgements; each one is required on its own', async () => {
    const dst = await newDest('ack');
    const count = async () => (await S.db.query(`SELECT (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1)::int AS p`, [dst.tenantId]))[0].p;
    const err = await post(dst, {}).catch((e) => e);
    expect(err.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
    for (const l of LABELS) expect(err.message + JSON.stringify(err.extra)).toContain(l);
    for (const missing of ['acknowledgeBatchRebuild', 'acknowledgeNegativeStock', 'acknowledgeDuplicateBarcodes']) {
      const some: any = { ...ALL, [missing]: false };
      await expect(post(dst, some)).rejects.toMatchObject({ code: 'ACKNOWLEDGEMENT_REQUIRED' });
    }
    expect(await count()).toBe(0);
  });

  it('POST with the acknowledgements: counts are authoritative, batches rebuilt FEFO, negative preserved, duplicates preserved, value unchanged, everything reconciles', async () => {
    const dst = await newDest('post');
    const r = await post(dst, ALL);
    expect(r.result).toBe('PASS');
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    const t = dst.tenantId;
    const qty = async (code: string) => Number((await S.db.query(`SELECT COALESCE(SUM(i.quantity_on_hand), 0)::text AS q FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id WHERE i.tenant_id = $1 AND p.sku = $2`, [t, code]))[0].q);
    const batches = async (code: string) => (await S.db.query(`SELECT b.batch_no, b.quantity_remaining::text AS q, b.cost_price::text AS c, b.expiry_date::text AS e FROM inventory_batches b JOIN shop_products p ON p.id = b.product_id WHERE b.tenant_id = $1 AND p.sku = $2 ORDER BY b.expiry_date NULLS LAST, b.batch_no`, [t, code]))
      .map((x: any) => [x.batch_no.replace(/^MIG-[0-9a-f]{8}-/, 'MIG-'), Number(x.q), Number(x.c), x.e]);
    // stock counts are the source's, exactly
    expect([await qty(sku.trim), await qty(sku.zero), await qty(sku.neg), await qty(sku.short), await qty(sku.ok)]).toEqual([12, 0, -3, 5, 6]);
    // TRIM: earliest-expiry batch B used up, A reduced to 5, no-expiry C untouched -> 5 + 7 = 12
    expect(await batches(sku.trim)).toEqual([['A', 5, 3, '2099-06-30'], ['C', 7, 1, null]]);
    expect(await batches(sku.zero)).toEqual([]); // no positive stale quantity survives
    expect(await batches(sku.neg)).toEqual([]); // no negative batch, the stale positive one is gone
    expect(await batches(sku.short)).toEqual([['S', 3, 9, '2099-01-01'], ['MIG-N' + (await batches(sku.short))[1][0].replace(/^MIG-N/, ''), 2, 10, null]]);
    expect((await batches(sku.short))[1][0]).toMatch(/^MIG-N\d+$/); // clearly identified, at the line's cost basis (10), only for the difference (2)
    expect(await batches(sku.ok)).toEqual([['K', 6, 4, '2099-01-01']]);
    // the negative position is a real Opening Stock movement with its valuation effect; nothing was zeroed
    const neg = (await S.db.query(`SELECT m.type, m.quantity::text AS q, m.unit_cost::text AS uc, m.total_cost::text AS tc FROM shop_inventory_movements m JOIN shop_products p ON p.id = m.product_id WHERE m.tenant_id = $1 AND p.sku = $2`, [t, sku.neg]));
    expect(neg).toEqual([{ type: 'Opening Stock — MyShop Migration', q: '-3.00', uc: '8.00', tc: '-24.00' }]);
    // a stock-0 line writes no movement (nothing to bring) and no positive counter
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_inventory_movements m JOIN shop_products p ON p.id = m.product_id WHERE m.tenant_id = $1 AND p.sku = $2`, [t, sku.zero]))[0].n).toBe(0);
    // reported inventory value: the source's 74, to the last decimal, with the negative effect in it; the accounting entry follows it
    const value = (await S.db.query(`SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v FROM shop_products p JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = $1 WHERE p.tenant_id = $1 AND p.is_active`, [t]))[0].v;
    expect(Number(value)).toBe(74);
    expect(await accountNet(S.db, t, '11301')).toBe(74);
    // three values: original source, normalized migration, and the recorded difference; the destination equals the NORMALIZED one exactly
    expect(r.report.batchNormalization).toMatchObject({ sourceOriginalValue: '136.5', importedOriginalValue: '136.5', importedNormalizedValue: '93', importedDifference: '-43.5', linesRebuilt: 4 });
    const layer = (await S.db.query(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1`, [t]))[0].v;
    expect(Number(layer)).toBe(93);
    expect(r.report.checks.find((c) => c.key === 'batch.layer')).toMatchObject({ expected: '93', actual: '93', diff: '0', ok: true });
    expect(r.report.checks.find((c) => c.key === 'identity.batchLayer')).toMatchObject({ expected: '136.5', actual: '136.5', ok: true });
    expect(r.report.negativeStock).toEqual([expect.objectContaining({ sku: sku.neg, quantity: '-3', valueEffect: '-24' })]);
    expect(r.report.duplicateBarcodes).toEqual([{ barcode: '999111', skus: [sku.d1, sku.d2] }]);
    // duplicate barcodes are preserved, not changed
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_products WHERE tenant_id = $1 AND barcode = '999111'`, [t]))[0].n).toBe(2);
    // the acknowledgements are on record with the package
    const rec = (await S.db.query(`SELECT decisions FROM migration_packages WHERE tenant_id = $1`, [t]))[0].decisions;
    expect(rec).toMatchObject(ALL);
    // pictures: local files, byte-identical, no web address
    const urls = await S.db.query(`SELECT sku, image_url FROM shop_products WHERE tenant_id = $1 AND image_url IS NOT NULL ORDER BY sku`, [t]);
    expect(urls.map((u: any) => u.sku)).toEqual([sku.abs, sku.avif]);
    for (const u of urls) expect(u.image_url).toMatch(/^\/uploads\/product\/migration-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{12}\.(jpg|avif)$/);
    const avifUrl = urls.find((u: any) => u.sku === sku.avif).image_url;
    expect(fs.readFileSync(path.join(tmpRoot, avifUrl.slice(1)))).toEqual(avif());
  }, 120_000);

  it('a stock line can still be excluded by name, and its stale batches are then accounted for in the original evidence', async () => {
    const dst = await newDest('excl');
    const r = await post(dst, { ...ALL, skus: { [sku.trim]: { stock: 'exclude' } } });
    expect(r.result).toBe('PASS');
    expect(r.report.excluded).toEqual([expect.objectContaining({ sku: sku.trim, quantity: '12' })]);
    expect(r.report.batchNormalization).toMatchObject({ sourceOriginalValue: '136.5', importedOriginalValue: '87', excludedOriginalValue: '49.5', linesRebuilt: 3 });
  }, 120_000);

  it('the AVIF is served as image/avif on this PC (Cloud\'s serving is unchanged)', async () => {
    const { createUploadsMiddleware } = await import('../../../middleware/uploadsMiddleware.js');
    const app = express();
    app.use('/uploads', ...createUploadsMiddleware(uploads()));
    const server = await new Promise<http.Server>((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    try {
      const base = `http://127.0.0.1:${(server.address() as any).port}`;
      process.env.MYSHOP_EDITION = 'simple';
      expect((await fetch(`${base}/uploads/product/pic.avif`)).headers.get('content-type')).toBe('image/avif');
      expect((await fetch(`${base}/uploads/product/abs.jpg`)).headers.get('content-type')).toBe('image/jpeg');
      // Cloud: a fresh copy of the module, loaded with the cloud edition, serves it exactly as before
      const { vi } = await import('vitest');
      vi.resetModules();
      process.env.MYSHOP_EDITION = 'cloud';
      const cloud = await import('../../../middleware/uploadsMiddleware.js');
      const app2 = express();
      app2.use('/uploads', ...cloud.createUploadsMiddleware(uploads()));
      const server2 = await new Promise<http.Server>((res) => { const s2 = app2.listen(0, '127.0.0.1', () => res(s2)); });
      try {
        expect((await fetch(`http://127.0.0.1:${(server2.address() as any).port}/uploads/product/pic.avif`)).headers.get('content-type')).not.toBe('image/avif');
      } finally { server2.close(); }
    } finally {
      process.env.MYSHOP_EDITION = 'simple';
      server.close();
    }
  });
});
