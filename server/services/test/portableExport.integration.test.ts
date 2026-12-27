/**
 * WP-12 / D3: the portable MyShop export (.zip) — format, round trip between two shops, refusals, and the books.
 * Throwaway PostgreSQL only; pictures are written to a temporary folder (the service reads <cwd>/uploads).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crc32, readZip, writeZip, ZipError } from '../portable/zip.js';
import { createShop, dropShop, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe('portable zip format', () => {
  it('round-trips files (stored and deflated) with checksums', () => {
    const big = Buffer.from('tea '.repeat(5000));
    const bin = Buffer.from([0, 1, 2, 250, 251, 255]);
    const files = readZip(writeZip([{ name: 'manifest.json', data: Buffer.from('{"a":1}') }, { name: 'data/big.txt', data: big }, { name: 'pictures/x.jpg', data: bin }]));
    expect([...files.keys()]).toEqual(['manifest.json', 'data/big.txt', 'pictures/x.jpg']);
    expect(files.get('data/big.txt')!.equals(big)).toBe(true);
    expect(files.get('pictures/x.jpg')!.equals(bin)).toBe(true);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
  it('refuses damage, unsafe names and non-zip input', () => {
    const z = writeZip([{ name: 'a.txt', data: Buffer.from('hello hello hello hello') }]);
    const bad = Buffer.from(z);
    bad[40] ^= 0xff; // inside the compressed body
    expect(() => readZip(bad)).toThrow(ZipError);
    expect(() => writeZip([{ name: '../evil.txt', data: Buffer.from('x') }])).toThrow(ZipError);
    expect(() => writeZip([{ name: 'C:/evil.txt', data: Buffer.from('x') }])).toThrow(ZipError);
    expect(() => readZip(Buffer.from('not a zip at all, sorry'))).toThrow(/not a MyShop export/);
  });
});

describe.skipIf(!url)('portable export → import (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let P: typeof import('../portable/portableService.js');
  let edition: string | undefined;
  let cwd = '';
  const shops: Shop[] = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-portable-'));
  const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    cwd = process.cwd();
    process.chdir(tmpRoot);
    S = await services();
    P = await import('../portable/portableService.js');
  });
  afterAll(async () => {
    process.chdir(cwd);
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const trial = async (s: Shop) => (await S.db.query(`SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM ledger_entries WHERE tenant_id = $1`, [s.tenantId]))[0];
  const obe = async (s: Shop) => n((await S.db.query(
    `SELECT COALESCE(SUM(le.credit - le.debit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id WHERE le.tenant_id = $1 AND a.code = '31005'`, [s.tenantId]))[0].v);

  async function sourceShop() {
    const s = await createShop(S.db, 'wp12-src');
    shops.push(s);
    const cats = (await import('../categories/categoryService.js')).getCategoryService();
    const bev = await cats.create(s.tenantId, { name: 'Beverages' });
    const tea = await cats.create(s.tenantId, { name: 'Tea', parentId: bev });
    fs.mkdirSync(path.join(tmpRoot, 'uploads', 'product'), { recursive: true });
    const pic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
    fs.writeFileSync(path.join(tmpRoot, 'uploads', 'product', 'tapal.jpg'), pic);
    const a: any = await S.shop.createProduct(s.tenantId, { name: 'Tapal Danedar 190g', sku: 'TAP-190', barcode: '8961601', cost_price: 300, retail_price: 350, subcategory_id: tea, image_url: '/uploads/product/tapal.jpg', tax_rate: 0 });
    const b: any = await S.shop.createProduct(s.tenantId, { name: 'Milkpak 1L', sku: 'MLK-1L', cost_price: 250, retail_price: 290, category_id: bev });
    const c: any = await S.shop.createProduct(s.tenantId, { name: 'Missing picture', sku: 'MISS-1', cost_price: 10, retail_price: 20, image_url: '/uploads/product/gone.jpg' });
    await S.shop.adjustInventory(s.tenantId, { productId: a.id, warehouseId: s.warehouseId, quantity: 12, type: 'Adjustment', reason: 'count', userId: s.owner } as any);
    await S.shop.adjustInventory(s.tenantId, { productId: b.id, warehouseId: s.warehouseId, quantity: 5, type: 'Adjustment', reason: 'count', userId: s.owner } as any);
    const ali = await S.khata.createCustomer(s.tenantId, { name: 'Ali Raza', contact_no: '03001234567' });
    await S.khata.addDebit(s.tenantId, ali.id, null, 1500, 'old credit');
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, note) VALUES ($1, $2, 'credit', 400, 'paid part')`, [s.tenantId, ali.id]);
    const sara = await S.khata.createCustomer(s.tenantId, { name: 'Sara (advance)' });
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, note) VALUES ($1, $2, 'credit', 200, 'advance')`, [s.tenantId, sara.id]);
    return { s, ids: { a: a.id, b: b.id, c: c.id } };
  }

  it('exports the shop, imports it into a new shop, and the stock, khata and books agree', async () => {
    const { s } = await sourceShop();
    const out = await new P.PortableService().exportShop(s.tenantId, { includeSales: true });
    expect(out.filename).toMatch(/^myshop-export_.*\.zip$/);
    expect(out.manifest).toMatchObject({ format: 'myshop-portable', version: 1, edition: 'simple', includesSales: true, counts: { categories: 2, items: 3, stock: 2, pictures: 1, picturesMissing: 1 } });
    const files = readZip(out.zip);
    expect(files.get('pictures/tapal.jpg')?.length).toBe(9);

    const t = await createShop(S.db, 'wp12-dst');
    shops.push(t);
    const r = await new P.PortableService().importShop(t.tenantId, out.zip, { id: t.owner }, { backup: async () => ({ filename: 'pre-import-test.dump' }) });
    expect(r).toMatchObject({ backup: 'pre-import-test.dump', imported: { categories: 2, items: 3, pictures: 1, stock: 2, khata: 2 } });

    const items = await S.db.query(
      `SELECT p.sku, p.barcode, p.cost_price, p.retail_price, p.image_url, m.name AS main, sc.name AS sub, COALESCE((SELECT SUM(quantity_on_hand) FROM shop_inventory i WHERE i.product_id = p.id), 0) AS qty
       FROM shop_products p LEFT JOIN categories m ON m.id = p.category_id LEFT JOIN categories sc ON sc.id = p.subcategory_id WHERE p.tenant_id = $1 ORDER BY p.sku`, [t.tenantId]);
    expect(items.map((i: any) => [i.sku, i.main, i.sub, n(i.qty), n(i.cost_price), n(i.retail_price)])).toEqual([
      ['MISS-1', null, null, 0, 10, 20], ['MLK-1L', 'Beverages', null, 5, 250, 290], ['TAP-190', 'Beverages', 'Tea', 12, 300, 350],
    ]);
    const tap = items.find((i: any) => i.sku === 'TAP-190');
    expect(tap.barcode).toBe('8961601');
    expect(fs.readFileSync(path.join(tmpRoot, tap.image_url.replace(/^\//, ''))).length).toBe(9);
    expect(items.find((i: any) => i.sku === 'MISS-1').image_url).toBeNull();

    const bal = await S.khata.getSummaryByCustomer(t.tenantId);
    expect(bal.map((b) => [b.customer_name, b.balance]).sort()).toEqual([['Ali Raza', 1100], ['Sara (advance)', -200]]);
    // Books: balanced; Opening Balance Equity = stock at cost (12×300 + 5×250) + receivables (1100 − 200).
    const tb = await trial(t);
    expect(n(tb.d)).toBe(n(tb.c));
    expect(await obe(t)).toBe(12 * 300 + 5 * 250 + 1100 - 200);
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'portable_import'`, [t.tenantId]);
    expect(audit).toHaveLength(1);

    // A second import (e.g. a retry after a lost answer) is refused: the shop is no longer new; nothing changes.
    const before = (await S.db.query(`SELECT COUNT(*)::int AS c FROM shop_products WHERE tenant_id = $1`, [t.tenantId]))[0].c;
    await expect(new P.PortableService().importShop(t.tenantId, out.zip, { id: t.owner }, { backup: async () => ({ filename: 'x' }) })).rejects.toMatchObject({ code: 'SHOP_NOT_EMPTY' });
    expect((await S.db.query(`SELECT COUNT(*)::int AS c FROM shop_products WHERE tenant_id = $1`, [t.tenantId]))[0].c).toBe(before);
  });

  it('refuses a damaged, foreign or newer file and a failed backup — before writing anything', async () => {
    const { s } = await sourceShop();
    const good = (await new P.PortableService().exportShop(s.tenantId)).zip;
    const t = await createShop(S.db, 'wp12-dst2');
    shops.push(t);
    const svc = new P.PortableService();
    const ok = { backup: async () => ({ filename: 'b.dump' }) };
    await expect(svc.importShop(t.tenantId, Buffer.from('hello'), { id: t.owner }, ok)).rejects.toMatchObject({ code: 'EXPORT_FILE_INVALID' });
    const files = readZip(good);
    const rebuild = (patch: (m: Map<string, Buffer>) => void) => { const m = new Map(files); patch(m); return writeZip([...m].map(([name, data]) => ({ name, data }))); };
    await expect(svc.importShop(t.tenantId, rebuild((m) => m.set('manifest.json', Buffer.from('{"format":"other"}'))), { id: t.owner }, ok)).rejects.toMatchObject({ code: 'EXPORT_FILE_INVALID' });
    await expect(svc.importShop(t.tenantId, rebuild((m) => m.set('manifest.json', Buffer.from('{"format":"myshop-portable","version":9}'))), { id: t.owner }, ok)).rejects.toMatchObject({ code: 'EXPORT_FILE_NEWER' });
    await expect(svc.importShop(t.tenantId, rebuild((m) => m.delete('pictures/tapal.jpg')), { id: t.owner }, ok)).rejects.toMatchObject({ code: 'EXPORT_FILE_INVALID', extra: { problems: [expect.stringMatching(/picture "tapal.jpg" is missing/)] } });
    await expect(svc.importShop(t.tenantId, rebuild((m) => m.set('data/stock.json', Buffer.from('[{"sku":"NOPE","quantity":3}]'))), { id: t.owner }, ok)).rejects.toMatchObject({ code: 'EXPORT_FILE_INVALID' });
    await expect(svc.importShop(t.tenantId, good, { id: t.owner }, { backup: async () => { throw new Error('disk full'); } })).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect((await S.db.query(`SELECT COUNT(*)::int AS c FROM shop_products WHERE tenant_id = $1`, [t.tenantId]))[0].c).toBe(0);
    expect((await S.db.query(`SELECT COUNT(*)::int AS c FROM categories WHERE tenant_id = $1`, [t.tenantId]))[0].c).toBe(0);
  });

  it('Cloud: export works, import is refused (it is done on the shop PC)', async () => {
    const { s } = await sourceShop();
    process.env.MYSHOP_EDITION = 'cloud';
    try {
      const out = await new P.PortableService().exportShop(s.tenantId);
      expect(out.manifest).toMatchObject({ edition: 'cloud', counts: { items: 3 } });
      await expect(new P.PortableService().importShop(s.tenantId, out.zip, { id: s.owner })).rejects.toMatchObject({ code: 'IMPORT_OFFLINE_ONLY' });
    } finally {
      process.env.MYSHOP_EDITION = 'simple';
    }
  });
});
