/**
 * MyShop migration package, format `myshop-migration` v1 — a current product/stock STATE (not history), source-neutral:
 * any MyShop edition can write it (shared export service), only Standalone posts it.
 *
 *   manifest.json            format, version, packageId, createdAt, contentHash, source, per-file SHA-256, counts, totals
 *   data/skus.json           full SKU masters (keyed by SKU code)
 *   data/categories.json     category tree the SKUs use
 *   data/warehouses.json     stores (matched by code at the destination)
 *   data/stock.json          one line per SKU and store: on hand, unit cost, reserved (informational)
 *   data/batches.json        the batch/lot layers (batch no, expiry, quantities, cost); a synthetic batch per SKU/store when the
 *                            source kept the stock without batches, so the whole sellable quantity is represented in batches
 *   data/image-map.json      every SKU -> picture file (SHA-256), or why there is none (missing / corrupt)
 *   images/<sha256>.<ext>    the real picture files (a picture shared by several SKUs is stored once)
 *
 * All quantities, costs and values are decimal STRINGS and are added with scaled integers (decimal.ts), never as floats.
 */
import crypto from 'node:crypto';
import { readZip, ZipError } from '../portable/zip.js';
import { decimalsOf, fmt, fmtWide, mul, parseDec, sumDec, sumWide, type Dec, type Wide } from './decimal.js';

export const MIGRATION_FORMAT = 'myshop-migration';
export const MIGRATION_VERSION = 1;
export const OPENING_STOCK_TYPE = 'Opening Stock — MyShop Migration';
export const MAX_PACKAGE_BYTES = 2 * 1024 ** 3;

export class PackageInvalid extends Error {
  constructor(public code: string, message: string, public problems: string[] = []) {
    super(message);
  }
}

export interface PkgWarehouse { code: string; name: string; location: string | null; active: boolean }
export interface PkgCategory { name: string; parent: string | null; showOn: { pos: boolean; reports: boolean; mobile: boolean } }
export interface PkgSku {
  sku: string; name: string; barcode: string | null; category: string | null; subcategory: string | null; unit: string;
  costPrice: string; averageCost: string; retailPrice: string; taxRate: string; reorderPoint: number;
  active: boolean; salesDeactivated: boolean; brand: string | null; description: string | null;
  mobile: { visible: boolean; price: string | null; sortOrder: number | null };
  weight: string | null; weightUnit: string | null; size: string | null; color: string | null; material: string | null; originCountry: string | null;
  attributes: Record<string, unknown>; discountPercentage: string | null; isOnSale: boolean; isPreOrder: boolean;
}
export interface PkgImage {
  sku: string; status: 'included' | 'missing' | 'corrupt';
  file?: string; sha256?: string; bytes?: number; ext?: string; originalName?: string; reason?: string;
}
export interface PkgStockLine { sku: string; warehouse: string; onHand: string; unitCost: string; reserved: string; layers: 'batches' | 'synthetic' | 'mismatch' | 'none' }
export interface PkgBatch {
  sku: string; warehouse: string; batchNo: string; expiry: string | null; received: string; remaining: string; cost: string;
  createdAt: string | null; synthetic: boolean;
}

export interface PkgTotals {
  skuCount: number; skuActiveCount: number; skusWithStock: number; stockLines: number;
  totalQuantity: string; reportedValue: string; allItemsValue: string;
  batchCount: number; batchQuantity: string; batchLayerValue: string;
  realBatchCount: number; realBatchLayerValue: string; syntheticBatchCount: number; syntheticBatchLayerValue: string;
  imagesReferenced: number; imagesIncluded: number; imagesMissing: number; imagesCorrupt: number; skusWithImages: number;
  reservedNotMigrated: string;
}

export interface Manifest {
  format: string; version: number; packageId: string; createdAt: string; contentHash: string;
  source: { edition: string; appVersion: string; schemaVersion: number; shopName: string };
  files: Record<string, { sha256: string; bytes: number }>;
  counts: Record<string, number>;
  totals: PkgTotals;
  /** Totals read from the source database itself (SQL numeric, one consistent snapshot), to be equal to `totals`. */
  sourceSql?: { reportedValue: string; allItemsValue: string; totalQuantity: string; batchLayerValue: string; batchQuantity: string };
  note?: string;
}

export interface ParsedPackage {
  manifest: Manifest;
  skus: PkgSku[]; categories: PkgCategory[]; warehouses: PkgWarehouse[];
  stock: PkgStockLine[]; batches: PkgBatch[]; images: PkgImage[];
  files: Map<string, Buffer>;
}

export const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

/** One hash over the package CONTENT (every file except the manifest), independent of package id and time: a re-export of unchanged data has the same hash. */
export function contentHashOf(files: Record<string, { sha256: string }>): string {
  return sha256(
    Object.keys(files)
      .filter((n) => n !== 'manifest.json')
      .sort()
      .map((n) => `${n}\t${files[n].sha256}\n`)
      .join('')
  );
}

/** The reported unit cost, exactly as the reports compute it: COALESCE(NULLIF(average_cost, 0), cost_price, 0). */
export function reportedUnitCost(avg: unknown, cost: unknown): string {
  const a = avg == null ? null : parseDec(String(avg));
  if (a !== null && a !== 0n) return fmt(a, 2);
  const c = cost == null ? null : parseDec(String(cost));
  return c !== null ? fmt(c, 2) : '0.00';
}

// ---- pictures -----------------------------------------------------------------------------------------------------------------

export type ImageExt = 'jpg' | 'png' | 'webp' | 'gif' | 'avif';

/**
 * AVIF is an ISO base-media file: a sequence of boxes, the first being `ftyp` with the brand `avif` or `avis` (major or compatible). It is only
 * called intact when the top-level boxes add up to exactly the file length (a cut-off file does not).
 */
function inspectAvif(buf: Buffer): { ext: ImageExt; intact: boolean } | null {
  if (buf.subarray(4, 8).toString('latin1') !== 'ftyp') return null;
  const ftypSize = buf.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > buf.length) return null;
  const brands = [buf.subarray(8, 12).toString('latin1')];
  for (let p = 16; p + 4 <= ftypSize; p += 4) brands.push(buf.subarray(p, p + 4).toString('latin1'));
  if (!brands.some((b) => b === 'avif' || b === 'avis')) return null;
  let pos = 0;
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos);
    if (size === 1) { if (pos + 16 > buf.length) break; size = Number(buf.readBigUInt64BE(pos + 8)); } else if (size === 0) size = buf.length - pos;
    if (size < 8) break;
    pos += size;
  }
  return { ext: 'avif', intact: pos === buf.length };
}

/** What the bytes really are (the file name is never trusted), and whether the file looks complete (not cut off). */
export function inspectImage(buf: Buffer): { ext: ImageExt; intact: boolean } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', intact: buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9 };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', intact: buf.subarray(buf.length - 12).equals(Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])) };
  }
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return { ext: 'gif', intact: buf[buf.length - 1] === 0x3b };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { ext: 'webp', intact: buf.readUInt32LE(4) + 8 === buf.length };
  }
  return inspectAvif(buf);
}

// ---- totals (exact) -------------------------------------------------------------------------------------------------------------

export const canonWide = (w: Wide): string => fmtWide(w, 12).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
export const canonDec = (d: Dec): string => canonWide(d * 10n ** 6n);

/** Totals computed from the package data alone (used to write the manifest and to recompute it at import). */
export function computeTotals(p: { skus: PkgSku[]; stock: PkgStockLine[]; batches: PkgBatch[]; images: PkgImage[] }): PkgTotals {
  const active = new Set(p.skus.filter((s) => s.active).map((s) => s.sku.toLowerCase()));
  const d = (v: string) => parseDec(v) ?? 0n;
  const lineValue = (l: PkgStockLine): Wide => mul(d(l.onHand), d(l.unitCost));
  const reported = sumWide(p.stock.filter((l) => active.has(l.sku.toLowerCase())).map(lineValue));
  const all = sumWide(p.stock.map(lineValue));
  const batchValue = (b: PkgBatch): Wide => mul(d(b.remaining), d(b.cost));
  const real = p.batches.filter((b) => !b.synthetic);
  const synth = p.batches.filter((b) => b.synthetic);
  const incl = p.images.filter((i) => i.status === 'included');
  return {
    skuCount: p.skus.length,
    skuActiveCount: p.skus.filter((s) => s.active).length,
    skusWithStock: new Set(p.stock.filter((l) => d(l.onHand) !== 0n).map((l) => l.sku.toLowerCase())).size,
    stockLines: p.stock.length,
    totalQuantity: canonDec(sumDec(p.stock.map((l) => d(l.onHand)))),
    reportedValue: canonWide(reported),
    allItemsValue: canonWide(all),
    batchCount: p.batches.length,
    batchQuantity: canonDec(sumDec(p.batches.map((b) => d(b.remaining)))),
    batchLayerValue: canonWide(sumWide(p.batches.map(batchValue))),
    realBatchCount: real.length,
    realBatchLayerValue: canonWide(sumWide(real.map(batchValue))),
    syntheticBatchCount: synth.length,
    syntheticBatchLayerValue: canonWide(sumWide(synth.map(batchValue))),
    imagesReferenced: p.images.length,
    imagesIncluded: incl.length,
    imagesMissing: p.images.filter((i) => i.status === 'missing').length,
    imagesCorrupt: p.images.filter((i) => i.status === 'corrupt').length,
    skusWithImages: new Set(incl.map((i) => i.sku.toLowerCase())).size,
    reservedNotMigrated: canonDec(sumDec(p.stock.map((l) => d(l.reserved)))),
  };
}

// ---- reading a package (structure only; the row-level review is in analysis.ts) ---------------------------------------------------

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const DATA_FILES = ['data/skus.json', 'data/categories.json', 'data/warehouses.json', 'data/stock.json', 'data/batches.json', 'data/image-map.json'] as const;

export function readPackage(buf: Buffer): ParsedPackage {
  let files: Map<string, Buffer>;
  try {
    files = readZip(buf, { maxFiles: 60000, maxTotalBytes: MAX_PACKAGE_BYTES });
  } catch (e: any) {
    throw new PackageInvalid('PACKAGE_FILE_INVALID', e instanceof ZipError ? e.message : 'This is not a MyShop migration package (.zip).');
  }
  const mf = files.get('manifest.json');
  if (!mf) throw new PackageInvalid('PACKAGE_FILE_INVALID', 'This ZIP has no manifest.json: it is not a MyShop migration package.');
  let manifest: Manifest;
  try {
    manifest = JSON.parse(mf.toString('utf8'));
  } catch {
    throw new PackageInvalid('PACKAGE_FILE_INVALID', 'manifest.json is not valid.');
  }
  if (manifest?.format !== MIGRATION_FORMAT) throw new PackageInvalid('PACKAGE_FILE_INVALID', 'This is not a MyShop migration package (it may be a normal MyShop export, which is imported elsewhere).');
  if (Number(manifest.version) > MIGRATION_VERSION) throw new PackageInvalid('PACKAGE_NEWER', `This package was made by a newer MyShop (format ${manifest.version}). Update MyShop on this PC first.`);
  if (!ID_RE.test(String(manifest.packageId ?? ''))) throw new PackageInvalid('PACKAGE_FILE_INVALID', 'The package has no valid package id.');
  const problems: string[] = [];
  const listed = manifest.files ?? {};
  for (const name of Object.keys(listed)) {
    const f = files.get(name);
    if (!f) problems.push(`${name} is listed in the manifest but is not in the file.`);
    else if (f.length !== listed[name].bytes || sha256(f) !== listed[name].sha256) problems.push(`${name} does not match its recorded SHA-256: the package is damaged or was changed.`);
  }
  for (const name of files.keys()) if (name !== 'manifest.json' && !listed[name]) problems.push(`${name} is in the file but not in the manifest.`);
  for (const name of DATA_FILES) if (!listed[name]) problems.push(`${name} is missing.`);
  if (!problems.length && contentHashOf(listed) !== manifest.contentHash) problems.push('The content hash in the manifest does not match the files.');
  if (problems.length) throw new PackageInvalid('PACKAGE_DAMAGED', `The package is damaged (${problems.length} problem(s)); nothing was imported.`, problems.slice(0, 50));
  const json = <T>(name: string): T[] => {
    try {
      const v = JSON.parse(files.get(name)!.toString('utf8'));
      if (!Array.isArray(v)) throw new Error('not a list');
      return v as T[];
    } catch {
      throw new PackageInvalid('PACKAGE_DAMAGED', `${name} in the package is not valid.`);
    }
  };
  return {
    manifest,
    skus: json<PkgSku>('data/skus.json'), categories: json<PkgCategory>('data/categories.json'), warehouses: json<PkgWarehouse>('data/warehouses.json'),
    stock: json<PkgStockLine>('data/stock.json'), batches: json<PkgBatch>('data/batches.json'), images: json<PkgImage>('data/image-map.json'),
    files,
  };
}

/** Precision the destination can hold: on-hand DECIMAL(15,2), batch quantity NUMERIC(15,4) (but must add up to an on-hand of 2), costs DECIMAL(15,2). */
export const QTY_DECIMALS = 2;
export const COST_DECIMALS = 2;
export const hasMoreDecimalsThan = (v: unknown, places: number): boolean => {
  const n = decimalsOf(v);
  return n === null || n > places;
};
