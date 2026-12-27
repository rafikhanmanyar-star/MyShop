/**
 * MyShop migration package — EXPORT (shared service layer: the same code can run for Cloud or Standalone data; it is source-neutral).
 * Reads one consistent snapshot (REPEATABLE READ, read-only) of the shop's current product + stock state and writes the
 * `myshop-migration` v1 ZIP (see packageFormat.ts). It writes nothing to the database and changes no business data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDatabaseService } from '../databaseService.js';
import { readEdition } from '../../config/edition.js';
import { writeZip, type ZipEntry } from '../portable/zip.js';
import { appSchemaVersion } from '../backupService.js';
import { parseDec, fmt } from './decimal.js';
import {
  MIGRATION_FORMAT, MIGRATION_VERSION, computeTotals, contentHashOf, inspectImage, reportedUnitCost, sha256,
  type Manifest, type PkgBatch, type PkgCategory, type PkgImage, type PkgSku, type PkgStockLine, type PkgWarehouse,
} from './packageFormat.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;

const str = (v: unknown, max = 2000): string | null => (v == null ? null : String(v).trim().slice(0, max) || null);
const money2 = (v: unknown): string => {
  const d = parseDec(v == null ? '0' : String(v));
  return d === null ? String(v) : fmt(d, 2);
};
const numStr = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  const d = parseDec(String(v));
  return d === null ? null : fmt(d, Math.max(0, Math.min(6, (String(v).split('.')[1] ?? '').replace(/0+$/, '').length)));
};

/** Run `fn` with a query function bound to ONE read-only REPEATABLE READ snapshot (so totals and rows agree), when PostgreSQL gives us a connection. */
async function withSnapshot<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const db = getDatabaseService();
  const pool = db.getType() === 'postgres' ? db.getPool() : null;
  if (!pool) return fn((sql, params) => db.query(sql, params));
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
    const out = await fn(async (sql, params) => (await client.query(sql, params)).rows);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export interface ExportOptions {
  /** Where the picture files live; default <cwd>/uploads (the Standalone data folder). */
  uploadsRoot?: string;
  now?: Date;
  appVersion?: string;
}

/**
 * Where a stored picture reference points. A reference may be a path (/uploads/product/x.jpg) or — in older Cloud rows — an absolute web address of the
 * shop's own API whose path is /uploads/product/...: only the PATH is used (as the product save does), so the picture is found in this shop's pictures
 * folder and the web address is never carried into the package or the destination.
 */
export function pictureRefPath(imageUrl: string): { path: string } | { reason: string } {
  const raw = String(imageUrl).trim();
  if (!/^https?:\/\//i.test(raw)) return { path: raw };
  let p: string;
  try {
    p = new URL(raw).pathname;
  } catch {
    return { reason: 'unreadable picture address' };
  }
  return p.startsWith('/uploads/product/') ? { path: p } : { reason: 'a web address that is not one of this shop\'s product pictures' };
}

function readPicture(uploadsRoot: string, imageUrlRaw: string | null): { buf?: Buffer; original?: string; reason?: string } {
  if (!imageUrlRaw) return {};
  const ref = pictureRefPath(imageUrlRaw);
  if ('reason' in ref) return { original: path.basename(String(imageUrlRaw).split('?')[0]), reason: ref.reason };
  const imageUrl = ref.path;
  const original = path.basename(String(imageUrl).split('?')[0]);
  if (!imageUrl.startsWith('/uploads/')) return { original, reason: 'not a picture stored on this PC' };
  let rel: string;
  try {
    rel = decodeURIComponent(imageUrl.split('?')[0].slice('/uploads/'.length));
  } catch {
    return { original, reason: 'unreadable picture path' };
  }
  const full = path.resolve(uploadsRoot, rel);
  if (!full.startsWith(uploadsRoot + path.sep)) return { original, reason: 'picture path outside the pictures folder' };
  try {
    if (!fs.statSync(full).isFile()) return { original, reason: 'picture file not found' };
    return { buf: fs.readFileSync(full), original };
  } catch {
    return { original, reason: 'picture file not found on this PC' };
  }
}

export class MigrationExportService {
  async exportPackage(tenantId: string, opts: ExportOptions = {}): Promise<{ filename: string; zip: Buffer; manifest: Manifest }> {
    const uploadsRoot = path.resolve(opts.uploadsRoot ?? path.resolve(process.cwd(), 'uploads'));
    const snap = await withSnapshot(tenantId, async (q) => {
      const tenant = (await q(`SELECT name, company_name FROM tenants WHERE id = $1`, [tenantId]))[0] ?? {};
      const warehouses = await q(`SELECT id, code, name, location, is_active FROM shop_warehouses WHERE tenant_id = $1 ORDER BY code, id`, [tenantId]);
      const cats = await q(
        `SELECT id, name, parent_id, show_on_pos, show_on_reports, show_on_mobile FROM categories
         WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL ORDER BY (parent_id IS NOT NULL), name, id`,
        [tenantId]
      );
      const products = await q(`SELECT * FROM shop_products WHERE tenant_id = $1 ORDER BY LOWER(sku), sku, id`, [tenantId]);
      const inv = await q(
        `SELECT product_id, warehouse_id, quantity_on_hand::text AS on_hand, quantity_reserved::text AS reserved FROM shop_inventory WHERE tenant_id = $1`,
        [tenantId]
      );
      const batches = await q(
        `SELECT id, product_id, warehouse_id, batch_no, expiry_date::text AS expiry, quantity_received::text AS received,
                quantity_remaining::text AS remaining, cost_price::text AS cost,
                to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created
         FROM inventory_batches WHERE tenant_id = $1 AND quantity_remaining > 0 ORDER BY created_at, id`,
        [tenantId]
      );
      const sql = {
        reportedValue: (await q(
          `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v
           FROM shop_products p JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = $1 WHERE p.tenant_id = $1 AND p.is_active = TRUE`,
          [tenantId]
        ))[0].v,
        allItemsValue: (await q(
          `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v
           FROM shop_products p JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = $1 WHERE p.tenant_id = $1`,
          [tenantId]
        ))[0].v,
        totalQuantity: (await q(
          `SELECT COALESCE(SUM(i.quantity_on_hand), 0)::text AS v FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id WHERE i.tenant_id = $1`,
          [tenantId]
        ))[0].v,
        batchQuantity: (await q(`SELECT COALESCE(SUM(quantity_remaining), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1 AND quantity_remaining > 0`, [tenantId]))[0].v,
        batchLayerValue: (await q(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1 AND quantity_remaining > 0`, [tenantId]))[0].v,
      };
      return { tenant, warehouses, cats, products, inv, batches, sql };
    });

    const packageId = randomUUID();
    const now = opts.now ?? new Date();

    const catById = new Map<string, any>(snap.cats.map((c: any) => [c.id, c]));
    const whById = new Map<string, any>(snap.warehouses.map((w: any) => [w.id, w]));
    const whCode = (id: string) => (whById.get(id)?.code as string | undefined) ?? id;

    const categories: PkgCategory[] = snap.cats.map((c: any) => ({
      name: c.name, parent: c.parent_id ? catById.get(c.parent_id)?.name ?? null : null,
      showOn: { pos: c.show_on_pos !== false, reports: c.show_on_reports !== false, mobile: c.show_on_mobile !== false },
    }));
    const warehouses: PkgWarehouse[] = snap.warehouses.map((w: any) => ({ code: String(w.code), name: String(w.name), location: str(w.location, 300), active: w.is_active !== false }));

    // ---- SKU masters + pictures ---------------------------------------------------------------------------------------------------
    const entries: ZipEntry[] = [];
    const imageFiles = new Map<string, string>(); // sha256 -> zip name
    const skus: PkgSku[] = [];
    const images: PkgImage[] = [];
    for (const p of snap.products) {
      const main = p.category_id ? catById.get(p.category_id) : null;
      const sub = p.subcategory_id ? catById.get(p.subcategory_id) : null;
      skus.push({
        sku: String(p.sku), name: String(p.name), barcode: str(p.barcode, 100), category: main?.name ?? null, subcategory: sub?.name ?? null,
        unit: str(p.unit, 30) ?? 'pcs', costPrice: money2(p.cost_price), averageCost: money2(p.average_cost), retailPrice: money2(p.retail_price),
        taxRate: numStr(p.tax_rate) ?? '0', reorderPoint: Number.isFinite(Number(p.reorder_point)) ? Number(p.reorder_point) : 10,
        active: p.is_active !== false, salesDeactivated: p.sales_deactivated === true, brand: str(p.brand, 200), description: str(p.mobile_description, 4000),
        mobile: { visible: p.mobile_visible !== false, price: numStr(p.mobile_price), sortOrder: p.mobile_sort_order == null ? null : Number(p.mobile_sort_order) },
        weight: numStr(p.weight), weightUnit: str(p.weight_unit, 30), size: str(p.size, 100), color: str(p.color, 100), material: str(p.material, 100), originCountry: str(p.origin_country, 100),
        attributes: p.attributes && typeof p.attributes === 'object' ? p.attributes : {}, discountPercentage: numStr(p.discount_percentage),
        isOnSale: p.is_on_sale === true, isPreOrder: p.is_pre_order === true,
      });
      if (!p.image_url) continue;
      const pic = readPicture(uploadsRoot, String(p.image_url));
      if (!pic.buf) {
        images.push({ sku: String(p.sku), status: 'missing', originalName: pic.original, reason: pic.reason });
        continue;
      }
      const info = inspectImage(pic.buf);
      if (!info) {
        images.push({ sku: String(p.sku), status: 'corrupt', originalName: pic.original, reason: 'the file is not a recognised picture (JPEG, PNG, WebP or GIF)' });
        continue;
      }
      if (!info.intact) {
        images.push({ sku: String(p.sku), status: 'corrupt', originalName: pic.original, reason: 'the picture file looks cut off' });
        continue;
      }
      const h = sha256(pic.buf);
      const name = `images/${h}.${info.ext}`;
      if (!imageFiles.has(h)) {
        imageFiles.set(h, name);
        entries.push({ name, data: pic.buf });
      }
      images.push({ sku: String(p.sku), status: 'included', file: name, sha256: h, bytes: pic.buf.length, ext: info.ext, originalName: pic.original });
    }

    // ---- stock lines + batch layers ------------------------------------------------------------------------------------------------
    const prodById = new Map<string, any>(snap.products.map((p: any) => [p.id, p]));
    const batchesByLine = new Map<string, any[]>();
    for (const b of snap.batches) {
      const k = `${b.product_id}|${b.warehouse_id}`;
      (batchesByLine.get(k) ?? batchesByLine.set(k, []).get(k)!).push(b);
    }
    const stock: PkgStockLine[] = [];
    const batches: PkgBatch[] = [];
    let synth = 0;
    // A store line is also needed where a store has batches but a stock count of 0 (or no stock row at all): those batches are real source data
    // (found in the real shop). They are carried as a line with quantity 0 and flagged 'mismatch', so the preview shows them; they are never dropped silently.
    const invKeys = new Set(snap.inv.map((r: any) => `${r.product_id}|${r.warehouse_id}`));
    const inventoryRows = [...snap.inv];
    for (const k of batchesByLine.keys()) if (!invKeys.has(k)) { const [product_id, warehouse_id] = k.split('|'); inventoryRows.push({ product_id, warehouse_id, on_hand: '0', reserved: '0' }); }
    const invSorted = inventoryRows.sort((a: any, b: any) => (String(prodById.get(a.product_id)?.sku ?? '').toLowerCase() + whCode(a.warehouse_id)).localeCompare(String(prodById.get(b.product_id)?.sku ?? '').toLowerCase() + whCode(b.warehouse_id)));
    for (const r of invSorted) {
      const p = prodById.get(r.product_id);
      if (!p) continue;
      const onHand = parseDec(r.on_hand) ?? 0n;
      const hasBatches = (batchesByLine.get(`${r.product_id}|${r.warehouse_id}`) ?? []).length > 0;
      if (onHand === 0n && !hasBatches) continue;
      const unitCost = reportedUnitCost(p.average_cost, p.cost_price);
      const rows = batchesByLine.get(`${r.product_id}|${r.warehouse_id}`) ?? [];
      let layers: PkgStockLine['layers'] = 'none';
      if (rows.length) {
        const sumRemaining = rows.reduce((a, b) => a + (parseDec(b.remaining) ?? 0n), 0n);
        layers = sumRemaining === onHand ? 'batches' : 'mismatch';
        for (const b of rows) {
          batches.push({
            sku: String(p.sku), warehouse: whCode(r.warehouse_id), batchNo: String(b.batch_no), expiry: b.expiry ? String(b.expiry).slice(0, 10) : null,
            received: String(b.received), remaining: String(b.remaining), cost: money2(b.cost), createdAt: b.created ?? null, synthetic: false,
          });
        }
      } else if (onHand > 0n) {
        layers = 'synthetic';
        synth += 1;
        batches.push({
          sku: String(p.sku), warehouse: whCode(r.warehouse_id), batchNo: `MIG-OPEN-${synth}`, expiry: null, received: fmt(onHand, 2), remaining: fmt(onHand, 2),
          cost: unitCost, createdAt: null, synthetic: true,
        });
      }
      stock.push({ sku: String(p.sku), warehouse: whCode(r.warehouse_id), onHand: fmt(onHand, 2), unitCost, reserved: money2(r.reserved), layers });
    }

    // ---- write ----------------------------------------------------------------------------------------------------------------------
    const json = (v: unknown) => Buffer.from(JSON.stringify(v));
    entries.push(
      { name: 'data/skus.json', data: json(skus) }, { name: 'data/categories.json', data: json(categories) }, { name: 'data/warehouses.json', data: json(warehouses) },
      { name: 'data/stock.json', data: json(stock) }, { name: 'data/batches.json', data: json(batches) }, { name: 'data/image-map.json', data: json(images) }
    );
    const files: Record<string, { sha256: string; bytes: number }> = {};
    for (const e of entries) files[e.name] = { sha256: sha256(e.data), bytes: e.data.length };
    const totals = computeTotals({ skus, stock, batches, images });

    const sourceSql = {
      reportedValue: snap.sql.reportedValue, allItemsValue: snap.sql.allItemsValue, totalQuantity: snap.sql.totalQuantity,
      batchLayerValue: snap.sql.batchLayerValue, batchQuantity: snap.sql.batchQuantity,
    };
    // The SQL figures and the package figures come from the same snapshot and must agree exactly, or the package is not written.
    const realBatchQuantity = batches.filter((b) => !b.synthetic).reduce((a, b) => a + (parseDec(b.remaining) ?? 0n), 0n);
    const checks: [string, unknown, unknown][] = [
      ['reported value', sourceSql.reportedValue, totals.reportedValue], ['all-items value', sourceSql.allItemsValue, totals.allItemsValue],
      ['total quantity', sourceSql.totalQuantity, totals.totalQuantity], ['batch-layer value', sourceSql.batchLayerValue, totals.realBatchLayerValue],
      ['batch quantity', sourceSql.batchQuantity, fmt(realBatchQuantity, 4)],
    ];
    for (const [what, a, b] of checks) {
      const x = parseDec(a);
      const y = parseDec(b);
      if (x === null || y === null || x !== y) throw new Error(`The export could not be made: the ${what} read from the database (${a}) and the ${what} of the package (${b}) differ. Nothing was written.`);
    }

    const manifest: Manifest = {
      format: MIGRATION_FORMAT, version: MIGRATION_VERSION, packageId, createdAt: now.toISOString(), contentHash: contentHashOf(files),
      source: { edition: readEdition(), appVersion: opts.appVersion ?? process.env.MYSHOP_APP_VERSION ?? 'unknown', schemaVersion: appSchemaVersion(), shopName: snap.tenant.company_name || snap.tenant.name || '' },
      files,
      counts: { skus: skus.length, categories: categories.length, warehouses: warehouses.length, stockLines: stock.length, batches: batches.length, images: imageFiles.size, imageReferences: images.length },
      totals, sourceSql,
      note: 'Current product and stock state only. Historical inventory movements, mobile-order reservations, sales and purchases are not part of this package.',
    };
    entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
    const slug = String(manifest.source.shopName || 'shop').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop';
    const stamp = manifest.createdAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return { filename: `myshop-migration_${slug}_${stamp}.zip`, zip: writeZip(entries, now), manifest };
  }
}

let instance: MigrationExportService | null = null;
export function getMigrationExportService(): MigrationExportService {
  return (instance ??= new MigrationExportService());
}
