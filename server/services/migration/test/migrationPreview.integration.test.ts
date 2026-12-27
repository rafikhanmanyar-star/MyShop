/**
 * Migration package — PREVIEW / VALIDATION on a real PostgreSQL. The preview reads the destination and writes nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, services, type Shop } from '../../corrections/test/kit.js';
import { buildOldShop, type OldShop } from './oldShop.js';
import { repack } from './pkgTools.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('migration package preview (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-migpv-'));
  const shops: Shop[] = [];
  let old: OldShop;
  let zip: Buffer;
  let M: typeof import('../migrationService.js');
  let St: typeof import('../migrationStaging.js');

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    cwd = process.cwd();
    process.chdir(tmpRoot);
    S = await services();
    M = await import('../migrationService.js');
    St = await import('../migrationStaging.js');
    old = await buildOldShop(S, 'pv', path.join(tmpRoot, 'uploads'));
    shops.push(old.shop);
    zip = (await M.getMigrationService().exportPackage(old.shop.tenantId)).zip;
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const newShop = async (tag: string) => {
    const s = await createShop(S.db, `pvd-${tag}`);
    shops.push(s);
    return s;
  };
  const preview = async (s: Shop, z: Buffer) => M.getMigrationService().preview(s.tenantId, St.stageBuffer(s.tenantId, z));
  const codes = (list: { code: string }[]) => list.map((f) => f.code);

  it('describes what posting would do and finds nothing wrong with a good package', async () => {
    const dst = await newShop('a');
    const { analysis: a } = await preview(dst, zip);
    expect(a.blocks).toEqual([]);
    expect(a.canPost).toBe(true);
    expect(a.skus).toMatchObject({ total: 8, toCreate: 8, existing: [] });
    expect(a.images).toMatchObject({ referenced: 5, included: 3, missing: 1, corrupt: 1 });
    expect(codes(a.info)).toEqual(expect.arrayContaining(['IMAGE_MISSING', 'IMAGE_CORRUPT']));
    // only the inactive item with stock needs an owner decision, and it may be imported or excluded
    expect(a.review.map((r) => [r.code, r.sku, r.options])).toEqual([['INACTIVE_WITH_STOCK', old.sku.old, ['import', 'exclude']]]);
    expect(a.needsDecisions).toBe(1);
    expect(a.stock).toMatchObject({ lines: 6, batches: 7, syntheticBatches: 4, totalQuantity: '163' });
    expect(a.totalsMatchManifest).toBe(true);
    // stores: the destination has MAIN (matched by code); the other store would be created
    expect(a.warehouses.map((w) => [w.code, w.suggested.mode])).toEqual([['MAIN', 'map'], ['UPPER', 'create']]);
  });

  it('writes nothing: no product, stock, movement, journal, category, store, picture or package row appears', async () => {
    const dst = await newShop('b');
    const snap = async () => (await S.db.query(
      `SELECT (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1)::int AS p, (SELECT COUNT(*) FROM shop_inventory WHERE tenant_id = $1)::int AS i,
              (SELECT COUNT(*) FROM shop_inventory_movements WHERE tenant_id = $1)::int AS m, (SELECT COUNT(*) FROM journal_entries WHERE tenant_id = $1)::int AS j,
              (SELECT COUNT(*) FROM categories WHERE tenant_id = $1)::int AS c, (SELECT COUNT(*) FROM shop_warehouses WHERE tenant_id = $1)::int AS w,
              (SELECT COUNT(*) FROM inventory_batches WHERE tenant_id = $1)::int AS b, (SELECT COUNT(*) FROM migration_packages WHERE tenant_id = $1)::int AS g`, [dst.tenantId]))[0];
    const files = () => fs.readdirSync(path.join(tmpRoot, 'uploads', 'product')).sort();
    const before = [await snap(), files()];
    await preview(dst, zip);
    await preview(dst, zip);
    expect([await snap(), files()]).toEqual(before);
  });

  it('refuses a damaged, altered, foreign or newer package as a whole', async () => {
    const dst = await newShop('c');
    const flip = Buffer.from(zip);
    flip[flip.length >> 1] ^= 0xff;
    await expect(preview(dst, flip)).rejects.toMatchObject({ code: expect.stringMatching(/PACKAGE_(FILE_INVALID|DAMAGED)/) });
    await expect(preview(dst, Buffer.from('not a zip at all, sorry'))).rejects.toMatchObject({ code: 'PACKAGE_FILE_INVALID' });
    // a data file changed without the manifest knowing -> SHA-256 mismatch
    const { writeZip, readZip } = await import('../../portable/zip.js');
    const m = readZip(zip);
    m.set('data/stock.json', Buffer.from(m.get('data/stock.json')!.toString('utf8').replace('"85.00"', '"86.00"')));
    await expect(preview(dst, writeZip([...m].map(([name, data]) => ({ name, data }))))).rejects.toMatchObject({ code: 'PACKAGE_DAMAGED' });
    // a picture swapped
    const m2 = readZip(zip);
    const img = [...m2.keys()].find((k) => k.startsWith('images/'))!;
    m2.set(img, Buffer.from('replaced'));
    await expect(preview(dst, writeZip([...m2].map(([name, data]) => ({ name, data }))))).rejects.toMatchObject({ code: 'PACKAGE_DAMAGED' });
    // a normal portable export is not a migration package; a newer format is refused with a clear message
    const portable = await new (await import('../../portable/portableService.js')).PortableService().exportShop(old.shop.tenantId);
    await expect(preview(dst, portable.zip)).rejects.toMatchObject({ code: 'PACKAGE_FILE_INVALID' });
    const newer = (() => { const mm = readZip(zip); const man = JSON.parse(mm.get('manifest.json')!.toString()); man.version = 9; mm.set('manifest.json', Buffer.from(JSON.stringify(man))); return writeZip([...mm].map(([name, data]) => ({ name, data }))); })();
    await expect(preview(dst, newer)).rejects.toMatchObject({ code: 'PACKAGE_NEWER' });
  });

  it('a package whose manifest totals do not match its data files is blocked', async () => {
    const dst = await newShop('d');
    const z = repack(zip, (p) => { p.stock[0].onHand = '31.00'; p.batches.filter((b) => b.sku === p.stock[0].sku)[0].remaining = '31.0000'; }, { keepTotals: true });
    const { analysis: a } = await preview(dst, z);
    expect(codes(a.blocks)).toContain('TOTALS_MISMATCH');
    expect(a.canPost).toBe(false);
  });

  it('matches by SKU: an existing SKU is shown, its master is not overwritten, and stock is never added on top of existing stock or movements', async () => {
    const dst = await newShop('e');
    // MLK exists with other prices and already has stock (movements); TEA exists with no stock and no movements; RICE exists with a movement only
    const mk = async (sku: string, name: string, cost: number) => (await S.shop.createProduct(dst.tenantId, { name, sku, cost_price: cost, retail_price: cost * 2 }) as any).id as string;
    const milk = await mk(old.sku.milk, 'Milk 1 litre (local)', 100);
    await mk(old.sku.tea, 'Tapal Danedar 190g', 298);
    const rice = await mk(old.sku.rice, 'Rice', 1200);
    await S.shop.adjustInventory(dst.tenantId, { productId: milk, warehouseId: dst.warehouseId, quantity: 4, type: 'Adjustment', reason: 't', userId: dst.owner } as any);
    await S.shop.adjustInventory(dst.tenantId, { productId: rice, warehouseId: dst.warehouseId, quantity: 3, type: 'Adjustment', reason: 't', userId: dst.owner } as any);
    await S.shop.adjustInventory(dst.tenantId, { productId: rice, warehouseId: dst.warehouseId, quantity: -3, type: 'Adjustment', reason: 't', userId: dst.owner } as any);
    const { analysis: a } = await preview(dst, zip);
    expect(a.skus.toCreate).toBe(5);
    const ex = new Map(a.skus.existing.map((e) => [e.sku, e]));
    expect(ex.get(old.sku.milk)).toMatchObject({ destName: 'Milk 1 litre (local)', hasStock: true, hasMovements: true });
    expect(ex.get(old.sku.milk)!.diffs).toEqual(expect.arrayContaining(['name', 'cost price', 'retail price']));
    expect(ex.get(old.sku.tea)).toMatchObject({ hasStock: false, hasMovements: false });
    expect(ex.get(old.sku.rice)).toMatchObject({ hasStock: false, hasMovements: true });
    const dest = a.review.filter((r) => r.code === 'DESTINATION_HAS_STOCK');
    expect(dest.map((r) => r.sku).sort()).toEqual([old.sku.milk, old.sku.rice, old.sku.rice].sort()); // rice in two stores, milk in one
    expect(dest.every((r) => r.options?.join() === 'exclude')).toBe(true); // can only be excluded, never imported
    expect(codes(a.info)).toContain('SKU_EXISTS');
    // the existing TEA (no stock, no movements) may receive its opening stock; its master is kept
    expect(a.review.some((r) => r.sku === old.sku.tea)).toBe(false);
  });

  it('problem rows are findings, never silent: negative stock, unsupported precision and batches that do not add up need a decision; malformed or duplicated data blocks', async () => {
    const dst = await newShop('f');
    const z1 = repack(zip, (p) => {
      p.stock.find((l) => l.sku === old.sku.soap)!.onHand = '-4.00';
      p.batches = p.batches.filter((b) => b.sku !== old.sku.soap);
      const milk = p.stock.find((l) => l.sku === old.sku.milk)!;
      milk.onHand = '30.005';
      p.batches.find((b) => b.sku === old.sku.milk)!.remaining = '30.0050';
      p.batches.find((b) => b.sku === old.sku.milk)!.received = '30.0050';
      p.batches.find((b) => b.sku === old.sku.tea && b.remaining === '25.0000')!.remaining = '24.0000'; // 24 + 60 != 85
    });
    const { analysis: a } = await preview(dst, z1);
    expect(a.blocks).toEqual([]);
    const by = (c: string) => a.review.filter((r) => r.code === c).map((r) => r.sku);
    expect(by('NEGATIVE_STOCK')).toEqual([old.sku.soap]);
    expect(by('QTY_PRECISION')).toEqual(expect.arrayContaining([old.sku.milk]));
    expect(by('BATCH_REBUILD')).toEqual([old.sku.tea]); // 24 + 60 = 84 but the stock count is 85: one migration batch for the difference
    // negative stock and rebuilt batches can be imported (after the acknowledgement) or excluded; unsupported precision can only be excluded
    expect(a.review.filter((r) => ['NEGATIVE_STOCK', 'BATCH_REBUILD'].includes(r.code)).every((r) => r.options?.join() === 'import,exclude')).toBe(true);
    expect(a.review.filter((r) => r.code === 'QTY_PRECISION').every((r) => r.options?.join() === 'exclude')).toBe(true);
    expect(a.acknowledgements.map((x) => x.label)).toEqual(['Rebuild stale batches to match source stock count', 'Preserve source negative stock as-is']);
    expect(a.normalization.rows.find((r) => r.sku === old.sku.tea)).toMatchObject({ kind: 'shortfall', stock: '85', originalBatchQty: '84', difference: '-1', normalizedBatchQty: '85' });
    expect(a.negativeStock).toEqual([expect.objectContaining({ sku: old.sku.soap, quantity: '-4', valueEffect: '-220' })]);

    const bad = async (mutate: Parameters<typeof repack>[1]) => codes((await preview(dst, repack(zip, mutate))).analysis.blocks);
    expect(await bad((p) => { p.stock[0].onHand = 'abc'; })).toContain('BAD_NUMBER');
    expect(await bad((p) => { p.skus.push({ ...p.skus[0], sku: p.skus[0].sku.toLowerCase() }); })).toContain('DUPLICATE_SKU_IN_PACKAGE');
    expect(await bad((p) => { p.stock[0].warehouse = 'NOWHERE'; })).toContain('STOCK_UNKNOWN_STORE');
    expect(await bad((p) => { p.stock.push({ sku: 'GHOST', warehouse: 'MAIN', onHand: '1.00', unitCost: '1.00', reserved: '0.00', layers: 'none' }); })).toContain('STOCK_UNKNOWN_SKU');
    expect(await bad((p) => { p.skus[0].retailPrice = '10.005'; })).toContain('PRICE_PRECISION');
    expect(await bad((p) => { p.stock.push({ ...p.stock[0] }); })).toContain('DUPLICATE_STOCK_LINE');
    expect(await bad((p) => { p.batches.push({ ...p.batches[0], warehouse: 'UPPER', sku: old.sku.nopic }); })).toContain('BATCH_WITHOUT_STOCK_LINE');
  });
});
