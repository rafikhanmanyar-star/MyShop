/**
 * Migration package — POSTING, duplicate protection and RECONCILIATION on a real PostgreSQL (throwaway database only).
 * Round trip between two throwaway shops: an "old MyShop" built through the real services -> package -> a new, empty shop.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, sell, services, type Shop } from '../../corrections/test/kit.js';
import { buildOldShop, type OldShop } from './oldShop.js';
import { repack } from './pkgTools.js';

const url = process.env.TEST_DATABASE_URL;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe.skipIf(!url)('migration package posting (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  let cwd = '';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-migpost-'));
  const shops: Shop[] = [];
  let old: OldShop;
  let zip: Buffer;
  let sourceSql: any;
  let M: typeof import('../migrationService.js');
  let St: typeof import('../migrationStaging.js');
  let Post: typeof import('../migrationPost.js');
  let backups = 0;
  const backup = async () => ({ filename: `pre-migration-test-${++backups}.dump` });
  const uploads = () => path.join(tmpRoot, 'uploads');
  const pics = () => fs.readdirSync(path.join(uploads(), 'product')).sort();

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
    old = await buildOldShop(S, 'po', uploads());
    shops.push(old.shop);
    const out = await M.getMigrationService().exportPackage(old.shop.tenantId);
    zip = out.zip;
    sourceSql = out.manifest.sourceSql;
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const newShop = async (tag: string) => {
    const s = await createShop(S.db, `pod-${tag}`);
    shops.push(s);
    return s;
  };
  const stage = (s: Shop, z = zip) => St.stageBuffer(s.tenantId, z);
  const post = (s: Shop, decisions: any = {}, z = zip, stagingId = stage(s, z)) =>
    Post.postPackage(s.tenantId, { id: s.owner, name: 'Karim' }, { stagingId, decisions }, { backup, uploadsRoot: uploads() });
  const all = { reviewDefault: 'import-where-allowed' as const };
  const state = async (s: Shop) => (await S.db.query(
    `SELECT (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1)::int AS products, (SELECT COUNT(*) FROM shop_inventory_movements WHERE tenant_id = $1)::int AS movements,
            (SELECT COUNT(*) FROM inventory_batches WHERE tenant_id = $1)::int AS batches, (SELECT COUNT(*) FROM journal_entries WHERE tenant_id = $1)::int AS journals,
            (SELECT COUNT(*) FROM categories WHERE tenant_id = $1)::int AS categories, (SELECT COUNT(*) FROM shop_warehouses WHERE tenant_id = $1)::int AS stores,
            (SELECT COUNT(*) FROM migration_packages WHERE tenant_id = $1)::int AS packages, (SELECT COALESCE(SUM(quantity_on_hand), 0) FROM shop_inventory WHERE tenant_id = $1)::text AS qty`, [s.tenantId]))[0];

  it('ROUND TRIP: SKUs, pictures, quantities, costs, batches and value arrive exactly; the books agree; the stock sells', async () => {
    const dst = await newShop('rt');
    const r = await post(dst, all);
    expect(r.result).toBe('PASS');
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.counts).toMatchObject({ skusCreated: 8, skusUpdated: 0, skusKept: 0, storesCreated: 1, categoriesCreated: 2, movements: 6, batches: 7, pictures: 3 });
    expect(r.backup).toMatch(/^pre-migration-test-/);

    // SKU masters
    const prod = async (sku: string) => (await S.db.query(`SELECT p.*, c.name AS main, sc.name AS sub FROM shop_products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories sc ON sc.id = p.subcategory_id WHERE p.tenant_id = $1 AND p.sku = $2`, [dst.tenantId, sku]))[0];
    const tea = await prod(old.sku.tea);
    expect(tea).toMatchObject({ name: 'Tapal Danedar 190g', barcode: 'po8961601', main: 'Beverages', sub: 'Tea', brand: 'Tapal', unit: 'pack', is_active: true });
    expect((await prod(old.sku.old)).is_active).toBe(false);

    // quantities, per SKU and store, and the stores themselves
    const stock = await S.db.query(
      `SELECT p.sku, w.code, i.quantity_on_hand::text AS q, i.quantity_reserved::text AS r FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id JOIN shop_warehouses w ON w.id = i.warehouse_id
       WHERE i.tenant_id = $1 AND i.quantity_on_hand <> 0 ORDER BY p.sku, w.code`, [dst.tenantId]);
    expect(stock.map((x: any) => [x.sku, x.code, Number(x.q), Number(x.r)])).toEqual([
      [old.sku.milk, 'MAIN', 30, 0], [old.sku.old, 'MAIN', 9, 0], [old.sku.rice, 'MAIN', 12, 0], [old.sku.rice, 'UPPER', 7, 0], [old.sku.soap, 'MAIN', 20, 0], [old.sku.tea, 'MAIN', 85, 0],
    ]);
    // the Opening Stock movements, the ledger the quantities came through
    const mv = await S.db.query(`SELECT type, reason, reference_id, quantity::text AS q, unit_cost::text AS uc FROM shop_inventory_movements WHERE tenant_id = $1 ORDER BY quantity DESC`, [dst.tenantId]);
    expect(mv).toHaveLength(6);
    expect(new Set(mv.map((m: any) => m.type))).toEqual(new Set(['Opening Stock — MyShop Migration']));
    expect(new Set(mv.map((m: any) => m.reference_id))).toEqual(new Set([r.packageId]));
    // batches: the real layers (received, remaining, cost, expiry) and one synthetic batch per un-batched SKU/store
    const tb = await S.db.query(`SELECT b.batch_no, b.expiry_date::text AS e, b.quantity_received::text AS rec, b.quantity_remaining::text AS rem, b.cost_price::text AS c FROM inventory_batches b JOIN shop_products p ON p.id = b.product_id WHERE b.tenant_id = $1 AND p.sku = $2 ORDER BY b.expiry_date`, [dst.tenantId, old.sku.tea]);
    expect(tb.map((b: any) => [b.e, Number(b.rec), Number(b.rem), Number(b.c)])).toEqual([['2099-06-30', 40, 25, 280], ['2099-12-31', 60, 60, 310]]);
    const syn = await S.db.query(`SELECT batch_no FROM inventory_batches WHERE tenant_id = $1 AND batch_no LIKE 'MIG-%'`, [dst.tenantId]);
    expect(syn).toHaveLength(4);
    expect(syn.every((b: any) => b.batch_no.startsWith(`MIG-${r.packageId.slice(0, 8)}-`))).toBe(true);

    // THE exact comparison the owner asked for: the system's own inventory value, source vs destination, to the last decimal
    const destValue = (await S.db.query(
      `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v FROM shop_products p JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = $1 WHERE p.tenant_id = $1 AND p.is_active = TRUE`, [dst.tenantId]))[0].v;
    expect(Number(destValue)).toBe(Number(sourceSql.reportedValue));
    expect(destValue.replace(/\.?0+$/, '')).toBe(String(sourceSql.reportedValue).replace(/\.?0+$/, ''));
    const report = await S.procurement.getInventoryValuationReport(dst.tenantId);
    expect(Number(report.totalValue ?? report.total_value ?? report.summary?.totalValue)).toBe(Number(sourceSql.reportedValue));
    const layer = (await S.db.query(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1 AND batch_no NOT LIKE 'MIG-%'`, [dst.tenantId]))[0].v;
    expect(Number(layer)).toBe(Number(sourceSql.batchLayerValue));

    // the books: one balanced entry, the inventory account equals the reported value (so the accounting page needs no equity plug)
    expect(await accountNet(S.db, dst.tenantId, '11301')).toBe(Math.round(Number(sourceSql.reportedValue) * 100) / 100);
    expect(await accountNet(S.db, dst.tenantId, '31005')).toBe(-Math.round(Number(sourceSql.reportedValue) * 100) / 100);
    const tb2 = (await S.db.query(`SELECT COALESCE(SUM(debit), 0)::text AS d, COALESCE(SUM(credit), 0)::text AS c FROM ledger_entries WHERE tenant_id = $1`, [dst.tenantId]))[0];
    expect(Number(tb2.d)).toBe(Number(tb2.c));

    // pictures: destination-owned files named for this package, byte-identical to the package pictures, one file per SKU, no old path, no URL
    const urls = await S.db.query(`SELECT sku, image_url FROM shop_products WHERE tenant_id = $1 AND image_url IS NOT NULL ORDER BY sku`, [dst.tenantId]);
    expect(urls.map((u: any) => u.sku)).toEqual([old.sku.milk, old.sku.tea, old.sku.dup].sort());
    for (const u of urls) {
      expect(u.image_url).toMatch(new RegExp(`^/uploads/product/migration-${r.packageId.slice(0, 8)}-[0-9a-f]{8}-[0-9a-f]{12}\\.(jpg|png)$`));
      expect(fs.existsSync(path.join(tmpRoot, u.image_url.replace(/^\//, '')))).toBe(true);
    }
    expect(new Set(urls.map((u: any) => u.image_url)).size).toBe(3);
    expect(sha(fs.readFileSync(path.join(tmpRoot, urls.find((u: any) => u.sku === old.sku.tea).image_url.replace(/^\//, ''))))).toBe(sha(fs.readFileSync(path.join(uploads(), 'product', 'po-tapal.jpg'))));
    expect((await prod(old.sku.soap)).image_url).toBeNull(); // missing in the source
    expect((await prod(old.sku.cut)).image_url).toBeNull(); // cut off in the source

    // the registry and the report
    const row = (await S.db.query(`SELECT * FROM migration_packages WHERE tenant_id = $1`, [dst.tenantId]))[0];
    expect(row).toMatchObject({ package_id: r.packageId, result: 'PASS', backup_filename: r.backup });
    expect(row.report.result).toBe('PASS');

    // the stock really sells: FEFO takes the first-expiring batch at its own cost; a synthetic batch sells too
    const teaId = (await prod(old.sku.tea)).id;
    const sale: any = await sell(S.shop, dst, teaId, 2);
    const cost = await S.db.query(`SELECT unit_cost_at_sale::text AS c FROM shop_sale_items WHERE sale_id = $1`, [sale.id]);
    expect(Number(cost[0].c)).toBe(280);
    await sell(S.shop, dst, (await prod(old.sku.soap)).id, 3);
    expect(Number((await S.db.query(`SELECT quantity_on_hand::text AS q FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2`, [dst.tenantId, teaId]))[0].q)).toBe(83);
  }, 120_000);

  it('DUPLICATES: the same package can never be posted twice (not even at the same moment); the same content under a new id needs an explicit review and can never double the stock', async () => {
    const dst = await newShop('dup');
    const first = await post(dst, all);
    expect(first.result).toBe('PASS');
    const after = await state(dst);
    // the same package again (same staged file and a fresh upload of the same file)
    await expect(post(dst, all)).rejects.toMatchObject({ code: 'PACKAGE_ALREADY_POSTED' });
    await expect(Post.postPackage(dst.tenantId, { id: dst.owner }, { stagingId: stage(dst), decisions: all }, { backup, uploadsRoot: uploads() })).rejects.toMatchObject({ code: 'PACKAGE_ALREADY_POSTED' });
    const pv = await M.getMigrationService().preview(dst.tenantId, stage(dst));
    expect(pv.analysis.blocks.map((b) => b.code)).toContain('PACKAGE_ALREADY_POSTED');
    expect(pv.analysis.canPost).toBe(false);
    expect(await state(dst)).toEqual(after);

    // a re-export of unchanged data: other package id, same content hash -> prominent warning, explicit acknowledgement
    const again = (await M.getMigrationService().exportPackage(old.shop.tenantId)).zip;
    const pv2 = await M.getMigrationService().preview(dst.tenantId, stage(dst, again));
    expect(pv2.analysis.duplicate.sameContent).toHaveLength(1);
    await expect(post(dst, all, again)).rejects.toMatchObject({ code: 'SAME_CONTENT_NOT_ACKNOWLEDGED' });
    // even acknowledged, every SKU now has stock and movements here: the lines can only be excluded; the quantities do not change
    await expect(post(dst, { acknowledgeSameContent: true }, again)).rejects.toMatchObject({ code: 'DECISIONS_REQUIRED' });
    const second = await post(dst, { acknowledgeSameContent: true, reviewDefault: 'exclude' }, again);
    expect(second.result).toBe('PASS');
    expect(second.report.excluded).toHaveLength(6);
    expect(second.counts).toMatchObject({ skusCreated: 0, movements: 0, batches: 0 });
    const end = await state(dst);
    expect(end.qty).toBe(after.qty);
    expect(end.movements).toBe(after.movements);
    expect(end.batches).toBe(after.batches);
    expect(end.journals).toBe(after.journals);

    // two requests at once for the same package: exactly one posts
    const dst2 = await newShop('race');
    const results = await Promise.allSettled([post(dst2, all), post(dst2, all), post(dst2, all)]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((x) => x.status === 'rejected').every((x: any) => x.reason?.code === 'PACKAGE_ALREADY_POSTED')).toBe(true);
    expect(Number((await state(dst2)).qty)).toBe(163);
    // the losers' cleanup removed only their own files: every picture of the winner is there
    const win = results.find((x) => x.status === 'fulfilled') as PromiseFulfilledResult<any>;
    for (const u of await S.db.query(`SELECT image_url FROM shop_products WHERE tenant_id = $1 AND image_url IS NOT NULL`, [dst2.tenantId])) expect(fs.existsSync(path.join(tmpRoot, u.image_url.slice(1)))).toBe(true);
    expect(win.value.counts.pictures).toBe(3);
    expect((await state(dst2)).movements).toBe(6);
  }, 180_000);

  it('DECISIONS: nothing is posted until every review line has an owner decision; excluded stock is accounted for exactly; an existing SKU master is kept unless the owner says update', async () => {
    const dst = await newShop('dec');
    // the inactive SKU needs an explicit choice
    await expect(post(dst, {})).rejects.toMatchObject({ code: 'DECISIONS_REQUIRED', extra: { items: [expect.stringContaining(old.sku.old)] } });
    expect((await state(dst)).products).toBe(0);
    // an existing SKU with no stock/movements and the same cost: master kept, stock added; another existing SKU with other data is only updated on request
    const mk = async (sku: string, name: string, cost: number, retail: number) => (await S.shop.createProduct(dst.tenantId, { name, sku, cost_price: cost, retail_price: retail }) as any).id as string;
    await mk(old.sku.rice, 'My own rice name', 1200, 1);
    await mk(old.sku.nopic, 'Local name for nopic', 10, 99);
    const r = await post(dst, { skus: { [old.sku.old]: { stock: 'exclude' }, [old.sku.nopic]: { master: 'update' } } });
    expect(r.result).toBe('PASS');
    const name = async (sku: string) => (await S.db.query(`SELECT name, retail_price::text AS rp FROM shop_products WHERE tenant_id = $1 AND sku = $2`, [dst.tenantId, sku]))[0];
    expect((await name(old.sku.rice)).name).toBe('My own rice name'); // kept (the cost matched, so its stock came in)
    expect((await name(old.sku.nopic)).name).toBe('No picture, no stock'); // updated on request
    expect(Number((await name(old.sku.nopic)).rp)).toBe(20);
    expect(r.counts).toMatchObject({ skusCreated: 6, skusUpdated: 1, skusKept: 1 });
    expect(r.report.excluded).toEqual([expect.objectContaining({ sku: old.sku.old, quantity: '9', reasons: ['INACTIVE_WITH_STOCK'] })]);
    const ident = r.report.checks.filter((c) => c.key.startsWith('identity.'));
    expect(ident.length).toBe(6);
    expect(ident.every((c) => c.ok)).toBe(true);
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_inventory WHERE tenant_id = $1 AND product_id = (SELECT id FROM shop_products WHERE tenant_id = $1 AND sku = $2) AND quantity_on_hand <> 0`, [dst.tenantId, old.sku.old]))[0].n).toBe(0);
    // an existing SKU with other cost: stock only with an explicit "update master"
    const dst2 = await newShop('dec2');
    await S.shop.createProduct(dst2.tenantId, { name: 'Milk (local)', sku: old.sku.milk, cost_price: 100, retail_price: 120 });
    const noBulk = { skus: { [old.sku.old]: { stock: 'exclude' as const } } };
    await expect(post(dst2, noBulk)).rejects.toMatchObject({ code: 'DECISIONS_REQUIRED', extra: { items: [expect.stringContaining(old.sku.milk)] } });
    const withUpdate = await post(dst2, { skus: { [old.sku.old]: { stock: 'exclude' }, [old.sku.milk]: { master: 'update' } } });
    expect(withUpdate.result).toBe('PASS');
    expect(Number((await S.db.query(`SELECT cost_price::text AS c FROM shop_products WHERE tenant_id = $1 AND sku = $2`, [dst2.tenantId, old.sku.milk]))[0].c)).toBe(245);
  }, 180_000);

  it('PROBLEM ROWS are excluded by decision, never rounded or dropped silently; the reconciliation still closes to zero', async () => {
    const dst = await newShop('prob');
    const z = repack(zip, (p) => {
      p.stock.find((l) => l.sku === old.sku.soap)!.onHand = '-4.00';
      p.batches = p.batches.filter((b) => b.sku !== old.sku.soap);
      const milk = p.stock.find((l) => l.sku === old.sku.milk)!;
      milk.onHand = '30.005';
      const mb = p.batches.find((b) => b.sku === old.sku.milk)!;
      mb.remaining = '30.0050';
      mb.received = '30.0050';
      p.batches.find((b) => b.sku === old.sku.tea && b.remaining === '25.0000')!.remaining = '24.0000';
    });
    // nothing is posted until the acknowledgements are given
    await expect(post(dst, {}, z)).rejects.toMatchObject({ code: 'ACKNOWLEDGEMENT_REQUIRED' });
    const acks = { acknowledgeBatchRebuild: true, acknowledgeNegativeStock: true };
    // unsupported precision can only be excluded; the inactive item still needs its own decision
    await expect(post(dst, { ...acks, skus: { [old.sku.milk]: { stock: 'import' } } }, z)).rejects.toMatchObject({ code: 'IMPORT_NOT_ALLOWED' });
    await expect(post(dst, acks, z)).rejects.toMatchObject({ code: 'DECISIONS_REQUIRED' });
    expect((await state(dst)).products).toBe(0);
    // milk (3 decimals) and the inactive item are excluded by name; the stale batches are rebuilt and the negative stock is preserved
    const r = await post(dst, { ...acks, skus: { [old.sku.milk]: { stock: 'exclude' }, [old.sku.old]: { stock: 'exclude' } } }, z);
    expect(r.result).toBe('PASS');
    expect(r.report.excluded.map((e) => e.sku).sort()).toEqual([old.sku.milk, old.sku.old].sort());
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(Number((await state(dst)).qty)).toBe(85 - 4 + 12 + 7); // tea 85 (one migration batch added), soap -4 PRESERVED, rice 19
    expect((await state(dst)).products).toBe(8); // every master came
    const batchOf = async (sku: string) => (await S.db.query(`SELECT b.batch_no, b.quantity_remaining::text AS q FROM inventory_batches b JOIN shop_products p ON p.id = b.product_id WHERE b.tenant_id = $1 AND p.sku = $2 ORDER BY b.expiry_date NULLS LAST, b.batch_no`, [dst.tenantId, sku])).map((x: any) => [x.batch_no.startsWith('MIG-') ? x.batch_no.replace(/^MIG-[0-9a-f]{8}-/, 'MIG-') : x.batch_no, Number(x.q)]);
    expect((await batchOf(old.sku.tea)).map((x: any) => x[1]).reduce((a: number, b: number) => a + b, 0)).toBe(85);
    expect((await batchOf(old.sku.tea)).some((x: any) => /^MIG-N\d+$/.test(x[0]))).toBe(true);
    expect(await batchOf(old.sku.soap)).toEqual([]); // negative position: no batch is invented
    const neg = (await S.db.query(`SELECT m.quantity::text AS q, m.type FROM shop_inventory_movements m JOIN shop_products p ON p.id = m.product_id WHERE m.tenant_id = $1 AND p.sku = $2`, [dst.tenantId, old.sku.soap]))[0];
    expect(Number(neg.q)).toBe(-4);
    expect(neg.type).toBe('Opening Stock — MyShop Migration');
    expect(r.report.negativeStock).toEqual([expect.objectContaining({ sku: old.sku.soap, quantity: '-4' })]);
    expect(r.report.batchNormalization.linesRebuilt).toBe(1); // tea (soap's batches were already removed in this fixture)
  }, 180_000);

  it('ALL OR NOTHING: a failure part-way leaves no product, stock, batch, journal, category, store, package row or picture; the package is not burned and posts later', async () => {
    const dst = await newShop('fail');
    const before = await state(dst);
    const filesBefore = pics();
    const acc = (await import('../../accountingService.js')).getAccountingService();
    const real = acc.getOrCreateAccountByCode.bind(acc);
    let armed = true;
    (acc as any).getOrCreateAccountByCode = async (...a: any[]) => { if (armed) throw new Error('simulated failure while posting the books'); return (real as any)(...a); };
    try {
      await expect(post(dst, all)).rejects.toMatchObject({ code: 'MIGRATION_STOPPED' });
    } finally {
      armed = false;
      (acc as any).getOrCreateAccountByCode = real;
    }
    expect(await state(dst)).toEqual(before);
    expect(pics()).toEqual(filesBefore); // the staged pictures were removed again
    const log = await S.db.query(`SELECT outcome FROM migration_package_attempts WHERE tenant_id = $1`, [dst.tenantId]);
    expect(log.map((x: any) => x.outcome)).toContain('failed');
    const ok = await post(dst, all);
    expect(ok.result).toBe('PASS');
  }, 180_000);

  it('RECONCILIATION IS ENFORCED: if the destination does not equal the package by even one paisa, the whole posting is rolled back', async () => {
    const dst = await newShop('recon');
    // a database trigger that adds a paisa to every batch cost of this shop only: the reconciliation must catch it
    await S.db.query(`CREATE OR REPLACE FUNCTION mig_test_skew() RETURNS trigger AS $$ BEGIN IF NEW.tenant_id = '${dst.tenantId}' THEN NEW.cost_price := NEW.cost_price + 0.01; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await S.db.query(`DROP TRIGGER IF EXISTS mig_test_skew ON inventory_batches`);
    await S.db.query(`CREATE TRIGGER mig_test_skew BEFORE INSERT ON inventory_batches FOR EACH ROW EXECUTE FUNCTION mig_test_skew()`);
    const before = await state(dst);
    const filesBefore = pics();
    try {
      await expect(post(dst, all)).rejects.toMatchObject({ code: 'RECONCILIATION_FAILED' });
    } finally {
      await S.db.query(`DROP TRIGGER IF EXISTS mig_test_skew ON inventory_batches`);
      await S.db.query(`DROP FUNCTION IF EXISTS mig_test_skew()`);
    }
    expect(await state(dst)).toEqual(before);
    expect(pics()).toEqual(filesBefore);
  }, 180_000);

  it('BACKUP FIRST: without a backup nothing is posted; the standalone edition only: Cloud can create a package but never import one', async () => {
    const dst = await newShop('bk');
    const before = await state(dst);
    await expect(Post.postPackage(dst.tenantId, { id: dst.owner }, { stagingId: stage(dst), decisions: all }, { backup: async () => { throw new Error('disk full'); }, uploadsRoot: uploads() })).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(await state(dst)).toEqual(before);
    process.env.MYSHOP_EDITION = 'cloud';
    try {
      await expect(M.getMigrationService().preview(dst.tenantId, stage(dst))).rejects.toMatchObject({ code: 'MIGRATION_IMPORT_OFFLINE_ONLY' });
      await expect(Post.postPackage(dst.tenantId, { id: dst.owner }, { stagingId: stage(dst), decisions: all }, { backup, uploadsRoot: uploads() })).rejects.toMatchObject({ code: 'MIGRATION_IMPORT_OFFLINE_ONLY' });
      const out = await M.getMigrationService().exportPackage(old.shop.tenantId); // the export works from any edition
      expect(out.manifest.source.edition).toBe('cloud');
    } finally {
      process.env.MYSHOP_EDITION = 'simple';
    }
    expect(await state(dst)).toEqual(before);
  }, 120_000);
});
