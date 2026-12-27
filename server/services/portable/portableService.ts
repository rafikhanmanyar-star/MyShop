/**
 * WP-12 / brief D3: the portable MyShop export (.zip) that moves a shop between editions.
 *
 *   manifest.json            { format: 'myshop-portable', version: 1, appVersion, exportedAt, edition, shop, counts, includesSales }
 *   data/categories.json     product category tree (main + sub)
 *   data/items.json          items (SKU, barcode, prices, tax, unit, reorder point, category path, picture file)
 *   data/stock.json          quantity on hand per item (all stores/warehouses summed)
 *   data/customers.json      khata customers (name, phone, company) with their khata balance
 *   data/sales.json          optional: sale history (headers + lines), for reference only — never imported
 *   pictures/<file>          item pictures stored on this PC
 *
 * Import (Simple / Network Main PC) is for a **new, empty shop** only (no items, sales or khata yet): it makes a
 * backup first, then creates categories, items (with pictures), opening stock (Dr Inventory / Cr Opening Balance
 * Equity, as a stock count does) and customers with their opening khata (Dr Trade Receivables / Cr Opening Balance
 * Equity, or the reverse for a customer in credit). Everything is validated before anything is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDatabaseService } from '../databaseService.js';
import { readEdition } from '../../config/edition.js';
import { readZip, writeZip, ZipError, type ZipEntry } from './zip.js';

export const PORTABLE_FORMAT = 'myshop-portable';
export const PORTABLE_VERSION = 1;

export class PortableRefused extends Error {
  constructor(public code: string, message: string, public statusCode = 409, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const money = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;
const str = (v: unknown, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const uploadsRoot = () => path.resolve(process.cwd(), 'uploads');
const PICTURE_EXT = /\.(jpe?g|png|webp|gif)$/i;

function appVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return process.env.npm_package_version || 'unknown';
  }
}

/** A stored picture path (/uploads/product/x.jpg) → the file on this PC, if it is there and inside uploads. */
function pictureFile(imageUrl: string | null): string | null {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) return null;
  const rel = decodeURIComponent(imageUrl.slice('/uploads/'.length));
  const full = path.resolve(uploadsRoot(), rel);
  if (!full.startsWith(uploadsRoot() + path.sep) || !PICTURE_EXT.test(full)) return null;
  return fs.existsSync(full) ? full : null;
}

export class PortableService {
  private db = getDatabaseService();

  /** Build the export for this shop. */
  async exportShop(tenantId: string, opts: { includeSales?: boolean } = {}): Promise<{ filename: string; zip: Buffer; manifest: any }> {
    const tenant = (await this.db.query(`SELECT name, company_name FROM tenants WHERE id = $1`, [tenantId]))[0] ?? {};
    const cats = await this.db.query(
      `SELECT id, name, parent_id, archived_at, show_on_pos, show_on_reports, show_on_mobile, sort_order FROM categories
       WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL ORDER BY (parent_id IS NOT NULL), sort_order, name`,
      [tenantId]
    );
    const products = await this.db.query(
      `SELECT id, name, sku, barcode, category_id, subcategory_id, unit, cost_price, retail_price, tax_rate, reorder_point,
              image_url, is_active, mobile_description FROM shop_products WHERE tenant_id = $1 ORDER BY name, sku`,
      [tenantId]
    );
    const stock = await this.db.query(
      `SELECT product_id, COALESCE(SUM(quantity_on_hand), 0) AS qty FROM shop_inventory WHERE tenant_id = $1 GROUP BY product_id`,
      [tenantId]
    );
    const customers = await this.db.query(
      `SELECT c.id, c.name, c.contact_no, c.company_name,
              COALESCE((SELECT SUM(CASE WHEN k.type = 'debit' THEN k.amount ELSE -k.amount END) FROM khata_ledger k WHERE k.tenant_id = c.tenant_id AND k.customer_id = c.id), 0) AS balance
       FROM contacts c WHERE c.tenant_id = $1 AND c.type = 'Client' ORDER BY c.name`,
      [tenantId]
    );
    const catById = new Map(cats.map((c: any) => [c.id, c]));
    const entries: ZipEntry[] = [];
    const usedPictureNames = new Set<string>();
    let pictures = 0;
    let picturesMissing = 0;
    const items = products.map((p: any) => {
      let picture: string | null = null;
      const file = pictureFile(p.image_url);
      if (file) {
        let base = path.basename(file).replace(/[^A-Za-z0-9._-]/g, '_');
        while (usedPictureNames.has(base)) base = `${randomUUID().slice(0, 8)}-${base}`;
        usedPictureNames.add(base);
        entries.push({ name: `pictures/${base}`, data: fs.readFileSync(file) });
        picture = base;
        pictures++;
      } else if (p.image_url) {
        picturesMissing++;
      }
      const main = p.category_id ? catById.get(p.category_id) : null;
      const sub = p.subcategory_id ? catById.get(p.subcategory_id) : null;
      return {
        name: p.name, sku: p.sku, barcode: p.barcode ?? null, unit: p.unit ?? 'pcs',
        costPrice: money(p.cost_price), retailPrice: money(p.retail_price), taxRate: Number(p.tax_rate ?? 0), reorderPoint: Number(p.reorder_point ?? 10),
        active: p.is_active !== false, description: p.mobile_description ?? null,
        category: main?.name ?? null, subcategory: sub?.name ?? null, picture,
      };
    });
    const skuById = new Map(products.map((p: any) => [p.id, p.sku]));
    const stockOut = stock.map((s: any) => ({ sku: skuById.get(s.product_id), quantity: Number(s.qty) })).filter((s: any) => s.sku && s.quantity !== 0);
    const categories = cats.map((c: any) => ({
      name: c.name, parent: c.parent_id ? catById.get(c.parent_id)?.name ?? null : null, archived: !!c.archived_at,
      showOn: { pos: c.show_on_pos !== false, reports: c.show_on_reports !== false, mobile: c.show_on_mobile !== false },
    }));
    const customersOut = customers.map((c: any) => ({ name: c.name, phone: c.contact_no ?? null, company: c.company_name ?? null, khataBalance: money(c.balance) }));
    let salesCount = 0;
    if (opts.includeSales) {
      const sales = await this.db.query(
        `SELECT s.id, s.sale_number, s.created_at, s.grand_total, s.payment_method, s.status, s.correction_status, c.name AS customer
         FROM shop_sales s LEFT JOIN contacts c ON c.id = s.customer_id AND c.tenant_id = s.tenant_id WHERE s.tenant_id = $1 ORDER BY s.created_at`,
        [tenantId]
      );
      const lines = await this.db.query(
        `SELECT si.sale_id, p.sku, p.name, si.quantity, si.unit_price, si.discount_amount, si.subtotal
         FROM shop_sale_items si LEFT JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id WHERE si.tenant_id = $1`,
        [tenantId]
      );
      const bySale = new Map<string, any[]>();
      for (const l of lines) {
        const a = bySale.get(l.sale_id) ?? [];
        a.push({ sku: l.sku, name: l.name, quantity: Number(l.quantity), unitPrice: money(l.unit_price), discount: money(l.discount_amount), total: money(l.subtotal) });
        bySale.set(l.sale_id, a);
      }
      const salesOut = sales.map((s: any) => ({ number: s.sale_number, at: s.created_at, total: money(s.grand_total), payment: s.payment_method, status: s.status, correction: s.correction_status ?? null, customer: s.customer ?? null, lines: bySale.get(s.id) ?? [] }));
      salesCount = salesOut.length;
      entries.push({ name: 'data/sales.json', data: Buffer.from(JSON.stringify(salesOut)) });
    }
    const manifest = {
      format: PORTABLE_FORMAT, version: PORTABLE_VERSION, appVersion: appVersion(), exportedAt: new Date().toISOString(), edition: readEdition(),
      shop: { name: tenant.company_name || tenant.name || '' },
      counts: { categories: categories.length, items: items.length, stock: stockOut.length, customers: customersOut.length, pictures, picturesMissing, sales: salesCount },
      includesSales: !!opts.includeSales,
      note: opts.includeSales ? 'data/sales.json is sale history for reference; importing never posts it.' : undefined,
    };
    entries.unshift(
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
      { name: 'data/categories.json', data: Buffer.from(JSON.stringify(categories)) },
      { name: 'data/items.json', data: Buffer.from(JSON.stringify(items)) },
      { name: 'data/stock.json', data: Buffer.from(JSON.stringify(stockOut)) },
      { name: 'data/customers.json', data: Buffer.from(JSON.stringify(customersOut)) },
    );
    const slug = String(manifest.shop.name || 'shop').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop';
    const stamp = manifest.exportedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return { filename: `myshop-export_${slug}_${stamp}.zip`, zip: writeZip(entries), manifest };
  }

  /** Read and check an export file completely, before anything is written. */
  parse(buf: Buffer) {
    let files: Map<string, Buffer>;
    try {
      files = readZip(buf);
    } catch (e: any) {
      throw new PortableRefused('EXPORT_FILE_INVALID', e instanceof ZipError ? e.message : 'This is not a MyShop export file (.zip).', 400);
    }
    const json = (name: string, required = true) => {
      const f = files.get(name);
      if (!f) {
        if (required) throw new PortableRefused('EXPORT_FILE_INVALID', `The export file has no ${name}.`, 400);
        return null;
      }
      try {
        return JSON.parse(f.toString('utf8'));
      } catch {
        throw new PortableRefused('EXPORT_FILE_INVALID', `${name} in the export file is not valid.`, 400);
      }
    };
    const manifest = json('manifest.json');
    if (manifest?.format !== PORTABLE_FORMAT) throw new PortableRefused('EXPORT_FILE_INVALID', 'This is not a MyShop export file.', 400);
    if (Number(manifest.version) > PORTABLE_VERSION) throw new PortableRefused('EXPORT_FILE_NEWER', `This export was made by a newer MyShop (format ${manifest.version}). Update MyShop on this PC first.`, 400);
    const categories = json('data/categories.json') ?? [];
    const items = json('data/items.json') ?? [];
    const stock = json('data/stock.json') ?? [];
    const customers = json('data/customers.json') ?? [];
    if (![categories, items, stock, customers].every(Array.isArray)) throw new PortableRefused('EXPORT_FILE_INVALID', 'The export file is damaged (data lists).', 400);
    const problems: string[] = [];
    const skus = new Set<string>();
    items.forEach((it: any, i: number) => {
      const sku = str(it?.sku, 100);
      if (!str(it?.name, 300)) problems.push(`Item ${i + 1}: no name.`);
      if (!sku) problems.push(`Item ${i + 1}: no SKU.`);
      else if (skus.has(sku.toLowerCase())) problems.push(`Item ${i + 1}: SKU "${sku}" appears twice.`);
      else skus.add(sku.toLowerCase());
      if (money(it?.costPrice) < 0 || money(it?.retailPrice) < 0) problems.push(`Item ${i + 1}: negative price.`);
      if (it?.picture && !files.has(`pictures/${it.picture}`)) problems.push(`Item ${i + 1}: picture "${it.picture}" is missing from the file.`);
    });
    stock.forEach((s: any, i: number) => {
      if (!skus.has(String(s?.sku ?? '').toLowerCase())) problems.push(`Stock line ${i + 1}: SKU "${s?.sku}" is not in the items.`);
      if (!Number.isFinite(Number(s?.quantity))) problems.push(`Stock line ${i + 1}: quantity is not a number.`);
    });
    customers.forEach((c: any, i: number) => {
      if (!str(c?.name, 300)) problems.push(`Customer ${i + 1}: no name.`);
      if (!Number.isFinite(Number(c?.khataBalance ?? 0))) problems.push(`Customer ${i + 1}: khata balance is not a number.`);
    });
    if (problems.length) throw new PortableRefused('EXPORT_FILE_INVALID', `The export file has ${problems.length} problem(s); nothing was imported.`, 400, { problems: problems.slice(0, 50) });
    return { manifest, categories, items, stock, customers, files };
  }

  /** Is this shop still empty (a new shop)? */
  async emptiness(tenantId: string) {
    const r = (await this.db.query(
      `SELECT (SELECT COUNT(*) FROM shop_products WHERE tenant_id = $1) AS items,
              (SELECT COUNT(*) FROM shop_sales WHERE tenant_id = $1) AS sales,
              (SELECT COUNT(*) FROM khata_ledger WHERE tenant_id = $1) AS khata`,
      [tenantId]
    ))[0];
    return { items: Number(r.items), sales: Number(r.sales), khata: Number(r.khata) };
  }

  /** Import an export file into this new, empty shop. */
  async importShop(tenantId: string, buf: Buffer, actor: { id: string; name?: string }, deps?: { backup?: () => Promise<{ filename: string }> }) {
    if (readEdition() === 'cloud') throw new PortableRefused('IMPORT_OFFLINE_ONLY', 'Importing a MyShop export is done on the shop PC (Simple or the Network main PC).', 404);
    const parsed = this.parse(buf);
    const e = await this.emptiness(tenantId);
    if (e.items || e.sales || e.khata) {
      throw new PortableRefused('SHOP_NOT_EMPTY', `This shop already has ${e.items} item(s), ${e.sales} sale(s) and ${e.khata} khata entr${e.khata === 1 ? 'y' : 'ies'}. A MyShop export is imported into a new shop only; nothing was imported.`, 409, { existing: e });
    }
    const wh = (await this.db.query(`SELECT id FROM shop_warehouses WHERE tenant_id = $1 ORDER BY created_at, id LIMIT 1`, [tenantId]))[0];
    if (!wh && parsed.stock.some((s: any) => Number(s.quantity) > 0)) throw new PortableRefused('NO_STORE', 'This shop has no store for the stock yet. Finish the shop set-up first.', 409);
    // A backup first, so the shop can be put back exactly as it was.
    let backup: string;
    try {
      const run = deps?.backup ?? (async () => (await import('../backupService.js')).getBackupService().createBackup('manual'));
      backup = (await run()).filename;
    } catch (err: any) {
      throw new PortableRefused('BACKUP_FAILED', `A backup could not be made before importing, so nothing was imported: ${err?.message || 'backup failed'}.`, 409);
    }

    const { getCategoryService } = await import('../categories/categoryService.js');
    const { getShopService } = await import('../shopService.js');
    const { getKhataService } = await import('../khataService.js');
    const { getAccountingService } = await import('../accountingService.js');
    const { COA } = await import('../../constants/accountCodes.js');
    const categories = getCategoryService();
    const shop = getShopService();
    const khata = getKhataService();
    const done = { categories: 0, items: 0, pictures: 0, stock: 0, customers: 0, khata: 0 };
    const warnings: string[] = [];
    try {
      // 1. Categories (mains, then subs); an existing category with the same name and parent is reused.
      const existing = await this.db.query(`SELECT id, name, parent_id FROM categories WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL`, [tenantId]);
      const key = (name: string, parentId: string | null) => `${parentId ?? ''}|${name.toLowerCase()}`;
      const ids = new Map<string, string>(existing.map((c: any) => [key(c.name, c.parent_id), c.id]));
      const mainId = new Map<string, string>();
      for (const c of existing) if (!c.parent_id) mainId.set(c.name.toLowerCase(), c.id);
      const ensure = async (name: string, parentId: string | null, showOn?: any) => {
        const k = key(name, parentId);
        if (ids.has(k)) return ids.get(k)!;
        const id = await categories.create(tenantId, { name, parentId, showOn });
        ids.set(k, id);
        done.categories++;
        return id;
      };
      for (const c of parsed.categories.filter((x: any) => !x.parent)) mainId.set(String(c.name).toLowerCase(), await ensure(String(c.name), null, c.showOn));
      for (const c of parsed.categories.filter((x: any) => x.parent)) {
        const parent = mainId.get(String(c.parent).toLowerCase()) ?? (await ensure(String(c.parent), null));
        await ensure(String(c.name), parent, c.showOn);
      }
      // 2. Items, with pictures copied into this PC's uploads.
      const picDir = path.join(uploadsRoot(), 'product');
      fs.mkdirSync(picDir, { recursive: true });
      const productIdBySku = new Map<string, { id: string; cost: number }>();
      for (const it of parsed.items) {
        let categoryId: string | null = null;
        let subcategoryId: string | null = null;
        if (it.category) {
          categoryId = mainId.get(String(it.category).toLowerCase()) ?? (await ensure(String(it.category), null));
          if (it.subcategory) subcategoryId = await ensure(String(it.subcategory), categoryId);
        }
        let imageUrl: string | null = null;
        if (it.picture) {
          const data = parsed.files.get(`pictures/${it.picture}`)!;
          const ext = path.extname(String(it.picture)).toLowerCase();
          if (PICTURE_EXT.test(ext)) {
            const fname = `product-import-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
            fs.writeFileSync(path.join(picDir, fname), data);
            imageUrl = `/uploads/product/${fname}`;
            done.pictures++;
          }
        }
        const created: any = await shop.createProduct(tenantId, {
          name: str(it.name, 300), sku: str(it.sku, 100), barcode: str(it.barcode, 100), unit: str(it.unit, 30) || 'pcs',
          cost_price: money(it.costPrice), retail_price: money(it.retailPrice), tax_rate: Number(it.taxRate ?? 0) || 0,
          reorder_point: Number.isFinite(Number(it.reorderPoint)) ? Math.max(0, Math.floor(Number(it.reorderPoint))) : 10,
          category_id: subcategoryId ? null : categoryId, subcategory_id: subcategoryId, image_url: imageUrl, mobile_description: str(it.description, 2000),
        });
        const id = created?.id ?? created?.data?.id;
        productIdBySku.set(String(it.sku).toLowerCase(), { id, cost: money(it.costPrice) });
        if (it.active === false && id) await this.db.query(`UPDATE shop_products SET is_active = FALSE WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
        done.items++;
      }
      // 3. Opening stock (a stock count: Dr Inventory / Cr Opening Balance Equity at cost).
      for (const s of parsed.stock) {
        const q = Number(s.quantity);
        const p = productIdBySku.get(String(s.sku).toLowerCase());
        if (!p?.id || !q) continue;
        if (q < 0) {
          warnings.push(`${s.sku}: negative stock (${q}) was not imported.`);
          continue;
        }
        await shop.adjustInventory(tenantId, { productId: p.id, warehouseId: wh.id, quantity: q, type: 'Adjustment', reason: 'Opening stock (imported)', userId: actor.id, openingLoad: true } as any);
        done.stock++;
      }
      // 4. Customers and opening khata (Dr Trade Receivables / Cr Opening Balance Equity; reversed for a credit).
      const accounting = getAccountingService();
      const recv = await accounting.getOrCreateAccountByCode(tenantId, COA.TRADE_RECEIVABLES, 'Trade Receivables', 'Asset');
      const obe = await accounting.getOrCreateAccountByCode(tenantId, COA.OPENING_BALANCE_EQUITY, 'Opening Balance Equity', 'Equity');
      const today = new Date().toISOString().slice(0, 10);
      for (const c of parsed.customers) {
        const cust = await khata.createCustomer(tenantId, { name: String(c.name).trim(), contact_no: str(c.phone, 40) ?? undefined, company_name: str(c.company, 200) ?? undefined });
        done.customers++;
        const bal = money(c.khataBalance);
        if (Math.abs(bal) < 0.005) continue;
        const note = `Opening balance (imported from ${parsed.manifest.shop?.name || 'a MyShop export'})`;
        await this.db.transaction(async (client: any) => {
          await client.query(
            `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note) VALUES ($1, $2, NULL, $3, $4, $5)`,
            [tenantId, cust.id, bal > 0 ? 'debit' : 'credit', Math.abs(bal), note]
          );
          const j = (await client.query(
            `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status) VALUES ($1, $2, $3, $4, 'Opening', $5, 'Posted') RETURNING id`,
            [tenantId, today, `OPEN-KH-${cust.id.slice(-8)}`, `${note}: ${cust.name}`, cust.id]
          ))[0].id;
          const [dr, cr] = bal > 0 ? [recv, obe] : [obe, recv];
          await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)`, [tenantId, j, dr, Math.abs(bal)]);
          await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)`, [tenantId, j, cr, Math.abs(bal)]);
        });
        done.khata++;
      }
    } catch (err: any) {
      throw new PortableRefused('IMPORT_STOPPED', `The import stopped part-way: ${err?.message || err}. Restore the backup made just before it (${backup}) to put the shop back as it was.`, 500, { done, backup });
    }
    await this.db.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    const { writeAudit } = await import('../corrections/audit.js');
    await writeAudit(this.db, tenantId, {
      entity: 'shop', entityId: tenantId, action: 'portable_import', actor: { id: actor.id, name: actor.name ?? '', role: 'admin' },
      after: { from: parsed.manifest.shop?.name ?? null, exportedAt: parsed.manifest.exportedAt ?? null, done, backup },
    }).catch(() => undefined);
    return { imported: done, warnings, backup, salesHistoryNotImported: parsed.manifest.includesSales ? parsed.manifest.counts?.sales ?? null : null };
  }
}

let instance: PortableService | null = null;
export function getPortableService(): PortableService {
  if (!instance) instance = new PortableService();
  return instance;
}
