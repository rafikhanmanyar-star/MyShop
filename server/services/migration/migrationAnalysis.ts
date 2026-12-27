/**
 * MyShop migration package — PREVIEW / VALIDATION. Reads the destination, writes NOTHING.
 * Findings come in three strengths:
 *   block   the package as a whole cannot be posted (damaged, duplicate SKUs, malformed numbers, the same package already posted...)
 *   review  one SKU/store line needs an owner decision before posting (unsupported precision, an inactive SKU with stock, a SKU that already
 *           has stock or movements here, ...). Nothing is ever rounded or dropped silently: the line is imported or excluded by an explicit
 *           decision, and an excluded line is listed in the reconciliation.
 *           Three kinds of review are settled by ONE explicit acknowledgement each (1.2.10): stale batches that are rebuilt to the stock count,
 *           negative stock that is preserved as it is, and duplicate barcodes that are preserved as they are.
 *   info    shown, no decision needed (existing SKU master kept, picture missing, zero cost...)
 */
import { getDatabaseService } from '../databaseService.js';
import { parseDec, decimalsOf, mul, sumWide, type Dec } from './decimal.js';
import { batchValue, normalizeBatches, type BatchNormalization } from './batchNormalize.js';
import {
  QTY_DECIMALS, COST_DECIMALS, canonDec, canonWide, computeTotals, inspectImage, reportedUnitCost, sha256,
  type ParsedPackage, type PkgBatch, type PkgImage, type PkgSku, type PkgStockLine, type PkgTotals,
} from './packageFormat.js';

export type Severity = 'block' | 'review' | 'info';
export interface Finding {
  code: string; severity: Severity; message: string; sku?: string; warehouse?: string;
  /** Duplicate barcode: the barcode and every SKU that carries it. */
  barcode?: string; skus?: string[];
  /** What the owner may choose for a review finding. */
  options?: ('import' | 'exclude')[];
}

export interface ExistingSku {
  sku: string; name: string; destName: string; destId: string; diffs: string[];
  hasStock: boolean; hasMovements: boolean; hasBatches: boolean; hasReserved: boolean;
}

export interface WarehouseChoice {
  code: string; name: string; used: boolean;
  suggested: { mode: 'map'; warehouseId: string; warehouseName: string } | { mode: 'create' };
}

export interface LineState {
  key: string; sku: string; warehouse: string; line: PkgStockLine;
  /** The batches that will be posted (after any rebuild to the stock count). */
  batches: PkgBatch[];
  /** The batches exactly as the source has them (evidence; the source totals are made of these). */
  originalBatches: PkgBatch[];
  norm: BatchNormalization | null;
  onHand: Dec; unitCost: Dec; findings: Finding[]; included: boolean;
}

/** The three acknowledgements, worded exactly as the owner reads them. */
export const ACK = {
  rebuild: { key: 'acknowledgeBatchRebuild', code: 'BATCH_REBUILD', label: 'Rebuild stale batches to match source stock count' },
  negative: { key: 'acknowledgeNegativeStock', code: 'NEGATIVE_STOCK', label: 'Preserve source negative stock as-is' },
  barcodes: { key: 'acknowledgeDuplicateBarcodes', code: 'DUPLICATE_BARCODE', label: 'Preserve duplicate source barcodes' },
} as const;
const GATED: Record<string, (typeof ACK)[keyof typeof ACK]> = { [ACK.rebuild.code]: ACK.rebuild, [ACK.negative.code]: ACK.negative };

export interface NormalizationRow {
  sku: string; store: string; kind: BatchNormalization['kind'];
  stock: string; originalBatchQty: string; difference: string; normalizedBatchQty: string; batchesAffected: number;
  affected: { batchNo: string; before: string; after: string }[];
}

export interface Analysis {
  packageId: string; contentHash: string; exportedAt: string; source: ParsedPackage['manifest']['source']; formatVersion: number;
  blocks: Finding[]; review: Finding[]; info: Finding[];
  duplicate: { samePackage: { postedAt: string; backup: string | null } | null; sameContent: { packageId: string; postedAt: string }[] };
  skus: { total: number; toCreate: number; existing: ExistingSku[] };
  images: { referenced: number; included: number; missing: number; corrupt: number; missingList: { sku: string; reason?: string }[] };
  stock: { lines: number; totalQuantity: string; reportedValue: string; allItemsValue: string; batches: number; batchLayerValue: string; syntheticBatches: number };
  warehouses: WarehouseChoice[];
  /** The stores of this PC a package store can be mapped to. */
  destStores: { id: string; code: string; name: string }[];
  totals: PkgTotals; totalsMatchManifest: boolean;
  /** Batches rebuilt to the stock count: the stock count, the cost basis and the reported value never change; only the stale batch rows do. */
  normalization: {
    linesAffected: number; batchesAffected: number; byKind: Record<string, number>; excessUnits: string; shortfallUnits: string;
    originalLayerValue: string; normalizedLayerValue: string; difference: string; rows: NormalizationRow[];
  };
  negativeStock: { sku: string; store: string; quantity: string; unitCost: string; valueEffect: string; staleBatchQty: string }[];
  duplicateBarcodes: { barcode: string; skus: string[] }[];
  /** Every acknowledgement this package needs before it can be posted (exact wording; the post must carry them as true). */
  acknowledgements: { key: string; label: string; count: number }[];
  /** Lines that need an owner decision of their own (the acknowledged kinds above are not counted here). */
  needsDecisions: number; canPost: boolean;
}

/** Internal analysis context (never serialised): what the posting needs. */
export interface AnalysisContext {
  analysis: Analysis; parsed: ParsedPackage; lines: LineState[]; skuByKey: Map<string, PkgSku>; existingByKey: Map<string, any>;
  imageBySku: Map<string, PkgImage & { verified: boolean }>; destWarehouses: any[];
}

const lc = (s: string) => s.trim().toLowerCase();
export const lineKey = (sku: string, wh: string) => `${lc(sku)}|${lc(wh)}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s: string) => DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

export async function analyse(tenantId: string, parsed: ParsedPackage): Promise<AnalysisContext> {
  const db = getDatabaseService();
  const blocks: Finding[] = [];
  const info: Finding[] = [];
  const blk = (code: string, message: string, extra: Partial<Finding> = {}) => blocks.push({ code, severity: 'block', message, ...extra });

  // ---- structure the package must have ---------------------------------------------------------------------------------------------
  const skuByKey = new Map<string, PkgSku>();
  for (const s of parsed.skus) {
    const sku = String(s?.sku ?? '').trim();
    if (!sku) { blk('SKU_EMPTY', 'A SKU in the package has no SKU code.'); continue; }
    if (!String(s?.name ?? '').trim()) blk('NAME_EMPTY', `SKU ${sku} has no name.`, { sku });
    if (skuByKey.has(lc(sku))) { blk('DUPLICATE_SKU_IN_PACKAGE', `SKU ${sku} appears twice in the package (SKU codes are compared ignoring capital letters).`, { sku }); continue; }
    skuByKey.set(lc(sku), s);
    for (const [label, v] of [['cost price', s.costPrice], ['average cost', s.averageCost], ['retail price', s.retailPrice]] as const) {
      const d = parseDec(v);
      if (d === null || d < 0n) blk('BAD_NUMBER', `SKU ${sku}: the ${label} "${String(v)}" is not a valid amount.`, { sku });
      else if ((decimalsOf(v) ?? 99) > COST_DECIMALS) blk('PRICE_PRECISION', `SKU ${sku}: the ${label} "${String(v)}" has more than ${COST_DECIMALS} decimals, which this PC cannot store. It is never rounded automatically.`, { sku });
    }
  }
  const whByKey = new Map(parsed.warehouses.map((w) => [lc(String(w.code)), w]));
  const batchesByLine = new Map<string, PkgBatch[]>();
  for (const b of parsed.batches) {
    const k = lineKey(String(b.sku), String(b.warehouse));
    (batchesByLine.get(k) ?? batchesByLine.set(k, []).get(k)!).push(b);
  }

  // ---- destination ------------------------------------------------------------------------------------------------------------------
  const skuKeys = [...skuByKey.keys()];
  const destRows = skuKeys.length
    ? await db.query(
        `SELECT p.id, p.sku, p.name, p.barcode, p.unit, p.cost_price::text AS cost_price, p.average_cost::text AS average_cost, p.retail_price::text AS retail_price, p.tax_rate::text AS tax_rate,
                p.reorder_point, p.is_active, p.image_url,
                COALESCE((SELECT SUM(i.quantity_on_hand) FROM shop_inventory i WHERE i.tenant_id = p.tenant_id AND i.product_id = p.id), 0)::text AS on_hand,
                COALESCE((SELECT SUM(i.quantity_reserved) FROM shop_inventory i WHERE i.tenant_id = p.tenant_id AND i.product_id = p.id), 0)::text AS reserved,
                (SELECT COUNT(*) FROM shop_inventory_movements m WHERE m.tenant_id = p.tenant_id AND m.product_id = p.id)::int AS movements,
                (SELECT COUNT(*) FROM inventory_batches b WHERE b.tenant_id = p.tenant_id AND b.product_id = p.id)::int AS batches
         FROM shop_products p WHERE p.tenant_id = $1 AND LOWER(p.sku) = ANY($2::text[])`,
        [tenantId, skuKeys]
      )
    : [];
  const existingByKey = new Map<string, any>();
  for (const r of destRows) {
    const k = lc(String(r.sku));
    if (existingByKey.has(k)) blk('DESTINATION_AMBIGUOUS_SKU', `This PC has two SKUs that differ only by capital letters (${r.sku}); the package SKU cannot be matched to one of them.`, { sku: String(r.sku) });
    existingByKey.set(k, r);
  }
  const destWarehouses = await db.query(`SELECT id, code, name FROM shop_warehouses WHERE tenant_id = $1 ORDER BY name, id`, [tenantId]);
  const dup = await db.query(
    `SELECT package_id, content_hash, posted_at::text AS posted_at, backup_filename FROM migration_packages WHERE tenant_id = $1 AND (package_id = $2 OR content_hash = $3) ORDER BY posted_at`,
    [tenantId, parsed.manifest.packageId, parsed.manifest.contentHash]
  );
  const samePkg = dup.find((r: any) => r.package_id === parsed.manifest.packageId) ?? null;
  const sameContent = dup.filter((r: any) => r.package_id !== parsed.manifest.packageId).map((r: any) => ({ packageId: String(r.package_id), postedAt: String(r.posted_at) }));
  if (samePkg) blk('PACKAGE_ALREADY_POSTED', `This package (${parsed.manifest.packageId}) was already posted on ${String(samePkg.posted_at).slice(0, 19).replace('T', ' ')}. It can never be posted twice.`);

  // ---- duplicate barcodes: shown, never changed ----------------------------------------------------------------------------------------
  const byBarcode = new Map<string, string[]>();
  for (const s of parsed.skus) {
    const code = String(s?.barcode ?? '').trim();
    if (code) (byBarcode.get(code) ?? byBarcode.set(code, []).get(code)!).push(String(s.sku));
  }
  const duplicateBarcodes = [...byBarcode].filter(([, v]) => v.length > 1).map(([barcode, skus]) => ({ barcode, skus }));
  let barcodeUnique = false;
  if (duplicateBarcodes.length) {
    // the owner's rule: preserve duplicates only if this PC's schema can hold them; a real uniqueness constraint makes them a BLOCK
    const u = await db.query(`SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'shop_products' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%barcode%' LIMIT 1`).catch(() => []);
    barcodeUnique = u.length > 0;
  }

  // ---- stock lines --------------------------------------------------------------------------------------------------------------------
  const lines: LineState[] = [];
  const seenLines = new Set<string>();
  const reviews: Finding[] = [];
  let lineSeq = 0;
  for (const l of parsed.stock) {
    const sku = String(l?.sku ?? '').trim();
    const wh = String(l?.warehouse ?? '').trim();
    const key = lineKey(sku, wh);
    const skuRec = skuByKey.get(lc(sku));
    if (!skuRec) { blk('STOCK_UNKNOWN_SKU', `A stock line names SKU "${sku}", which is not in the package.`, { sku, warehouse: wh }); continue; }
    if (!whByKey.has(lc(wh))) { blk('STOCK_UNKNOWN_STORE', `A stock line for ${sku} names store "${wh}", which is not in the package.`, { sku, warehouse: wh }); continue; }
    if (seenLines.has(key)) { blk('DUPLICATE_STOCK_LINE', `SKU ${sku} has two stock lines for store ${wh}.`, { sku, warehouse: wh }); continue; }
    seenLines.add(key);
    lineSeq += 1;
    const onHandRaw = parseDec(l.onHand);
    const costRaw = parseDec(l.unitCost);
    if (onHandRaw === null) { blk('BAD_NUMBER', `Stock line ${sku} / ${wh}: the quantity "${String(l.onHand)}" is not a number.`, { sku, warehouse: wh }); continue; }
    if (costRaw === null) { blk('BAD_NUMBER', `Stock line ${sku} / ${wh}: the unit cost "${String(l.unitCost)}" is not a number.`, { sku, warehouse: wh }); continue; }
    if (parseDec(l.reserved) === null) { blk('BAD_NUMBER', `Stock line ${sku} / ${wh}: the reserved quantity "${String(l.reserved)}" is not a number.`, { sku, warehouse: wh }); continue; }
    const f: Finding[] = [];
    const rev = (code: string, message: string, options: Finding['options'] = ['exclude']) => f.push({ code, severity: 'review', message, sku, warehouse: wh, options });
    const bs = batchesByLine.get(key) ?? [];
    if ((decimalsOf(l.onHand) ?? 99) > QTY_DECIMALS) rev('QTY_PRECISION', `${sku} in ${wh}: the quantity ${l.onHand} has more decimals than this PC stores (${QTY_DECIMALS}). It is never rounded automatically.`);
    if (costRaw < 0n) rev('NEGATIVE_COST', `${sku}: the unit cost ${l.unitCost} is negative.`);
    if ((decimalsOf(l.unitCost) ?? 99) > COST_DECIMALS) rev('COST_PRECISION', `${sku}: the unit cost ${l.unitCost} has more decimals than this PC stores (${COST_DECIMALS}).`);
    // the batch layers must add up to the quantity, exactly
    let layerSum = 0n;
    let batchesOk = true;
    for (const b of bs) {
      const rem = parseDec(b.remaining);
      const rec = parseDec(b.received);
      const cost = parseDec(b.cost);
      if (rem === null || rec === null || cost === null) { batchesOk = false; blk('BAD_NUMBER', `A batch of ${sku} / ${wh} (${b.batchNo}) has a number that is not valid.`, { sku, warehouse: wh }); continue; }
      layerSum += rem;
      if (rem <= 0n) rev('BATCH_INVALID', `Batch ${b.batchNo} of ${sku} has no quantity left.`);
      if (rec < rem) rev('BATCH_INVALID', `Batch ${b.batchNo} of ${sku}: received ${b.received} is less than remaining ${b.remaining}.`);
      if ((decimalsOf(b.remaining) ?? 99) > QTY_DECIMALS) rev('QTY_PRECISION', `Batch ${b.batchNo} of ${sku}: the quantity ${b.remaining} has more decimals than this PC can hold in the stock count (${QTY_DECIMALS}).`);
      if ((decimalsOf(b.received) ?? 99) > 4) rev('QTY_PRECISION', `Batch ${b.batchNo} of ${sku}: the received quantity ${b.received} has more than 4 decimals.`);
      if (cost < 0n || (decimalsOf(b.cost) ?? 99) > COST_DECIMALS) rev('COST_PRECISION', `Batch ${b.batchNo} of ${sku}: the cost ${b.cost} cannot be stored (negative or more than ${COST_DECIMALS} decimals).`);
      if (b.expiry != null && !validDate(String(b.expiry))) rev('BATCH_INVALID', `Batch ${b.batchNo} of ${sku}: the expiry date "${String(b.expiry)}" is not a date.`);
    }
    // the stock count is the official quantity: stale batches are rebuilt to it (never the other way round)
    let norm: BatchNormalization | null = null;
    let lineBatches = bs;
    if (batchesOk && !(onHandRaw === 0n && bs.length === 0)) {
      const r = normalizeBatches(onHandRaw, costRaw, bs, lineSeq, { sku, warehouse: wh });
      norm = r.norm;
      lineBatches = r.batches;
    }
    if (onHandRaw < 0n) {
      rev(ACK.negative.code, `${sku} in ${wh} has NEGATIVE stock (${l.onHand}). It is preserved exactly as the source has it: the Opening Stock movement, the stock count and its effect on the inventory value. No negative batch is invented${norm ? `, and the stale positive batch quantity (${canonDec(norm.originalQty)}) is set to 0` : ''}. Correct it in the business after the migration.`, ['import', 'exclude']);
    } else if (norm) {
      const diff = canonDec(norm.difference < 0n ? -norm.difference : norm.difference);
      const text = norm.kind === 'trim'
        ? `the stock count is ${l.onHand} but the batches add up to ${canonDec(norm.originalQty)} (${diff} more). The stock count is official: ${norm.batchesAffected} batch(es) are reduced by ${diff}, earliest expiry first, so the batches add up to ${canonDec(norm.normalizedQty)}.`
        : norm.kind === 'zero'
          ? `the stock count is 0 but the batches still hold ${canonDec(norm.originalQty)}. They are set to 0.`
          : `the batches add up to ${canonDec(norm.originalQty)} but the stock count is ${l.onHand}. One migration batch of ${diff} at cost ${canonDec(costRaw)} is added for the difference.`;
      rev(ACK.rebuild.code, `${sku} in ${wh}: ${text} The stock count, the cost basis and the inventory value do not change.`, ['import', 'exclude']);
    }
    if (onHandRaw > 0n && !skuRec.active) rev('INACTIVE_WITH_STOCK', `${sku} is inactive but has ${l.onHand} in stock in ${wh}. Import it (it stays inactive and is outside the reported inventory value) or exclude it.`, ['import', 'exclude']);
    const dest = existingByKey.get(lc(sku));
    if (dest) {
      const destOnHand = parseDec(dest.on_hand) ?? 0n;
      const destReserved = parseDec(dest.reserved) ?? 0n;
      if (destOnHand !== 0n || dest.movements > 0 || dest.batches > 0 || destReserved !== 0n) {
        rev('DESTINATION_HAS_STOCK', `${sku} already exists on this PC and already has stock, stock movements, batches or a reservation. Opening stock is never added on top of it.`);
      } else if ((parseDec(reportedUnitCost(dest.average_cost, dest.cost_price)) ?? 0n) !== costRaw) {
        // the inventory value is quantity x the item's cost: bringing stock onto an item with another cost would change the value that was exported
        rev('COST_DIFFERS', `${sku} already exists here with another cost (${reportedUnitCost(dest.average_cost, dest.cost_price)} here, ${l.unitCost} in the package). Update its master data to bring the package's cost, or exclude its stock; otherwise the inventory value would not match the source.`);
      }
    }
    if (onHandRaw > 0n && costRaw === 0n) info.push({ code: 'ZERO_COST', severity: 'info', message: `${sku} in ${wh} has stock but a cost of 0.`, sku, warehouse: wh });
    if (onHandRaw === 0n && bs.length === 0) continue; // nothing to bring
    lines.push({ key, sku, warehouse: wh, line: l, batches: lineBatches, originalBatches: bs, norm, onHand: onHandRaw, unitCost: costRaw, findings: f, included: false });
    reviews.push(...f);
  }
  for (const b of parsed.batches) {
    if (!seenLines.has(lineKey(String(b.sku), String(b.warehouse)))) blk('BATCH_WITHOUT_STOCK_LINE', `A batch of ${b.sku} in ${b.warehouse} (${b.batchNo}) has no stock line.`, { sku: String(b.sku), warehouse: String(b.warehouse) });
  }

  // ---- pictures: re-checked here, never trusted from the manifest --------------------------------------------------------------------
  const imageBySku = new Map<string, PkgImage & { verified: boolean }>();
  const missingList: { sku: string; reason?: string }[] = [];
  let corrupt = 0;
  let included = 0;
  for (const im of parsed.images) {
    const skuRec = skuByKey.get(lc(String(im.sku)));
    if (!skuRec) { blk('IMAGE_UNKNOWN_SKU', `A picture entry names SKU "${im.sku}", which is not in the package.`, { sku: String(im.sku) }); continue; }
    if (imageBySku.has(lc(String(im.sku)))) { blk('DUPLICATE_IMAGE_ENTRY', `SKU ${im.sku} has two picture entries.`, { sku: String(im.sku) }); continue; }
    let verified = false;
    let status = im.status;
    if (im.status === 'included') {
      const buf = parsed.files.get(String(im.file));
      const insp = buf ? inspectImage(buf) : null;
      if (!buf || sha256(buf) !== im.sha256) { blk('IMAGE_DAMAGED', `The picture of ${im.sku} does not match its recorded SHA-256.`, { sku: String(im.sku) }); status = 'corrupt'; }
      else if (!insp || !insp.intact) { status = 'corrupt'; info.push({ code: 'IMAGE_CORRUPT', severity: 'info', message: `The picture of ${im.sku} is damaged; the SKU will be imported without a picture.`, sku: String(im.sku) }); }
      else verified = true;
    }
    if (status === 'included' && verified) included += 1;
    else if (status === 'corrupt') {
      corrupt += 1;
      if (im.status === 'corrupt') info.push({ code: 'IMAGE_CORRUPT', severity: 'info', message: `The picture of ${im.sku} was damaged in the source (${im.reason ?? 'unreadable'}); the SKU will be imported without a picture.`, sku: String(im.sku) });
    }
    else { missingList.push({ sku: String(im.sku), reason: im.reason }); info.push({ code: 'IMAGE_MISSING', severity: 'info', message: `No picture file for ${im.sku}${im.reason ? ` (${im.reason})` : ''}; it will be imported without a picture.`, sku: String(im.sku) }); }
    imageBySku.set(lc(String(im.sku)), { ...im, status: verified ? 'included' : status === 'included' ? 'corrupt' : status, verified });
  }

  // ---- existing SKUs: show, never overwrite silently -----------------------------------------------------------------------------------
  const existing: ExistingSku[] = [];
  for (const [k, d] of existingByKey) {
    const s = skuByKey.get(k);
    if (!s) continue;
    const diffs: string[] = [];
    if (String(d.name).trim() !== s.name.trim()) diffs.push('name');
    if ((d.barcode ?? '') !== (s.barcode ?? '')) diffs.push('barcode');
    if ((d.unit ?? 'pcs') !== s.unit) diffs.push('unit');
    for (const [col, key, label] of [['cost_price', 'costPrice', 'cost price'], ['retail_price', 'retailPrice', 'retail price'], ['tax_rate', 'taxRate', 'tax rate']] as const) {
      if ((parseDec(d[col]) ?? 0n) !== (parseDec((s as any)[key]) ?? 0n)) diffs.push(label);
    }
    if (Number(d.reorder_point) !== Number(s.reorderPoint)) diffs.push('reorder point');
    if ((d.is_active !== false) !== s.active) diffs.push('active');
    existing.push({
      sku: s.sku, name: s.name, destName: String(d.name), destId: String(d.id), diffs,
      hasStock: (parseDec(d.on_hand) ?? 0n) !== 0n, hasMovements: Number(d.movements) > 0, hasBatches: Number(d.batches) > 0, hasReserved: (parseDec(d.reserved) ?? 0n) !== 0n,
    });
    info.push({ code: 'SKU_EXISTS', severity: 'info', sku: s.sku, message: `${s.sku} already exists on this PC${diffs.length ? ` (differs in: ${diffs.join(', ')})` : ' (same master data)'}. Its master data is kept unless you choose to update it.` });
  }

  // ---- stores ----------------------------------------------------------------------------------------------------------------------------
  const usedStores = new Set(lines.map((l) => lc(l.warehouse)));
  const destByCode = new Map(destWarehouses.map((w: any) => [lc(String(w.code)), w]));
  const usedPackageStores = parsed.warehouses.filter((w) => usedStores.has(lc(String(w.code))));
  const warehouses: WarehouseChoice[] = parsed.warehouses.map((w) => {
    const same = destByCode.get(lc(String(w.code)));
    const used = usedStores.has(lc(String(w.code)));
    let suggested: WarehouseChoice['suggested'] = { mode: 'create' };
    if (same) suggested = { mode: 'map', warehouseId: String(same.id), warehouseName: String(same.name) };
    else if (used && usedPackageStores.length === 1 && destWarehouses.length === 1) suggested = { mode: 'map', warehouseId: String(destWarehouses[0].id), warehouseName: String(destWarehouses[0].name) };
    return { code: String(w.code), name: String(w.name), used, suggested };
  });

  // ---- totals recomputed from the files; they must equal the manifest -----------------------------------------------------------------
  const totals = computeTotals({ skus: parsed.skus, stock: parsed.stock, batches: parsed.batches, images: parsed.images });
  const m = parsed.manifest.totals;
  const totalsMatch = !!m && (Object.keys(totals) as (keyof PkgTotals)[]).every((k) => String(totals[k]) === String(m[k]));
  if (!totalsMatch) blk('TOTALS_MISMATCH', 'The totals written in the manifest do not match the data files of the package. The package is not consistent and cannot be posted.');

  for (const g of duplicateBarcodes) {
    const message = `Barcode ${g.barcode} is on ${g.skus.length} SKUs: ${g.skus.join(', ')}. Barcode values are never changed automatically; correct them before the shop goes live.`;
    if (barcodeUnique) blk('DUPLICATE_BARCODE_UNIQUE', `${message} This PC does not allow two SKUs with the same barcode, so the package cannot be posted as it is.`, { barcode: g.barcode, skus: g.skus });
    else reviews.push({ code: ACK.barcodes.code, severity: 'review', message, barcode: g.barcode, skus: g.skus, options: ['import'] });
  }
  const review = reviews;
  const decisionKeys = new Set(review.filter((r) => !GATED[r.code] && r.code !== ACK.barcodes.code).map((r) => `${lc(r.sku ?? '')}|${lc(r.warehouse ?? '')}`));
  const needsDecisions = decisionKeys.size;
  const normLines = lines.filter((l) => l.norm);
  const origLayer = sumWide(lines.flatMap((l) => l.originalBatches).map(batchValue));
  const normLayer = sumWide(lines.flatMap((l) => l.batches).map(batchValue));
  const byKind: Record<string, number> = {};
  for (const l of normLines) byKind[l.norm!.kind] = (byKind[l.norm!.kind] ?? 0) + 1;
  const sumPos = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
  const normalization: Analysis['normalization'] = {
    linesAffected: normLines.length, batchesAffected: normLines.reduce((n, l) => n + l.norm!.batchesAffected, 0), byKind,
    excessUnits: canonDec(sumPos(normLines.map((l) => (l.norm!.difference > 0n ? l.norm!.difference : 0n)))),
    shortfallUnits: canonDec(sumPos(normLines.map((l) => (l.norm!.difference < 0n ? -l.norm!.difference : 0n)))),
    originalLayerValue: canonWide(origLayer), normalizedLayerValue: canonWide(normLayer), difference: canonWide(normLayer - origLayer),
    rows: normLines.map((l) => ({
      sku: l.sku, store: l.warehouse, kind: l.norm!.kind, stock: canonDec(l.norm!.stock), originalBatchQty: canonDec(l.norm!.originalQty),
      difference: canonDec(l.norm!.difference), normalizedBatchQty: canonDec(l.norm!.normalizedQty), batchesAffected: l.norm!.batchesAffected, affected: l.norm!.affected.slice(0, 6),
    })),
  };
  const negativeStock = lines.filter((l) => l.onHand < 0n).map((l) => ({
    sku: l.sku, store: l.warehouse, quantity: canonDec(l.onHand), unitCost: canonDec(l.unitCost), valueEffect: canonWide(mul(l.onHand, l.unitCost)), staleBatchQty: canonDec(l.norm?.originalQty ?? 0n),
  }));
  const acknowledgements = [
    { key: ACK.rebuild.key, label: ACK.rebuild.label, count: lines.filter((l) => l.findings.some((f) => f.code === ACK.rebuild.code)).length },
    { key: ACK.negative.key, label: ACK.negative.label, count: negativeStock.length },
    { key: ACK.barcodes.key, label: ACK.barcodes.label, count: barcodeUnique ? 0 : duplicateBarcodes.length },
  ].filter((a) => a.count > 0);
  const analysis: Analysis = {
    packageId: parsed.manifest.packageId, contentHash: parsed.manifest.contentHash, exportedAt: parsed.manifest.createdAt, source: parsed.manifest.source, formatVersion: parsed.manifest.version,
    blocks, review, info,
    duplicate: { samePackage: samePkg ? { postedAt: String(samePkg.posted_at), backup: samePkg.backup_filename ?? null } : null, sameContent },
    skus: { total: parsed.skus.length, toCreate: parsed.skus.filter((s) => !existingByKey.has(lc(s.sku))).length, existing },
    images: { referenced: parsed.images.length, included, missing: missingList.length, corrupt, missingList: missingList.slice(0, 200) },
    stock: {
      lines: lines.length, totalQuantity: totals.totalQuantity, reportedValue: totals.reportedValue, allItemsValue: totals.allItemsValue,
      batches: totals.batchCount, batchLayerValue: totals.batchLayerValue, syntheticBatches: totals.syntheticBatchCount,
    },
    warehouses, destStores: destWarehouses.map((w: any) => ({ id: String(w.id), code: String(w.code), name: String(w.name) })), totals, totalsMatchManifest: totalsMatch,
    normalization, negativeStock, duplicateBarcodes, acknowledgements,
    needsDecisions, canPost: blocks.length === 0,
  };
  return { analysis, parsed, lines, skuByKey, existingByKey, imageBySku, destWarehouses };
}

// ---- owner decisions -> posting plan ----------------------------------------------------------------------------------------------------

export interface Decisions {
  /** Per SKU: what to do with its stock lines and its existing master. */
  skus?: Record<string, { stock?: 'import' | 'exclude'; master?: 'keep' | 'update' }>;
  /** Every review line without its own decision: 'exclude' (lines that allow import are excluded too unless 'import-where-allowed'). */
  reviewDefault?: 'exclude' | 'import-where-allowed';
  /** Package warehouse code -> a destination store, or a new one. Absent = the suggestion shown in the preview. */
  warehouses?: Record<string, { mode: 'map'; warehouseId: string } | { mode: 'create' }>;
  /** The owner has seen that the same content was posted before under another package id. */
  acknowledgeSameContent?: boolean;
  /** "Rebuild stale batches to match source stock count" */
  acknowledgeBatchRebuild?: boolean;
  /** "Preserve source negative stock as-is" */
  acknowledgeNegativeStock?: boolean;
  /** "Preserve duplicate source barcodes" */
  acknowledgeDuplicateBarcodes?: boolean;
}

export class DecisionsRequired extends Error {
  constructor(public code: string, message: string, public items: string[] = []) {
    super(message);
  }
}

export interface Plan {
  included: LineState[];
  excluded: { line: LineState; reason: string; codes: string[] }[];
  masterUpdate: Set<string>; // lower-case SKU keys the owner chose to update
  warehouseMap: Map<string, { mode: 'map'; warehouseId: string; name: string } | { mode: 'create'; name: string; location: string | null }>;
}

export function buildPlan(ctx: AnalysisContext, decisions: Decisions = {}): Plan {
  const a = ctx.analysis;
  if (a.blocks.length) throw new DecisionsRequired('PACKAGE_BLOCKED', `The package has ${a.blocks.length} problem(s) that stop it from being posted.`, a.blocks.slice(0, 20).map((b) => b.message));
  if (a.duplicate.sameContent.length && !decisions.acknowledgeSameContent) {
    throw new DecisionsRequired('SAME_CONTENT_NOT_ACKNOWLEDGED', 'The same stock content was already posted under another package id (a re-export?). Review it and confirm that you want to post it again.');
  }
  const included: LineState[] = [];
  const excluded: Plan['excluded'] = [];
  const undecided: string[] = [];
  const missingAck = new Map<string, string[]>();
  const ackOf = (f: Finding) => GATED[f.code];
  const ackGiven = (f: Finding) => !!(decisions as Record<string, unknown>)[ackOf(f).key];
  const needAck = (l: LineState, rev: Finding[]) => { for (const f of rev.filter(ackOf)) if (!ackGiven(f)) (missingAck.get(ackOf(f).label) ?? missingAck.set(ackOf(f).label, []).get(ackOf(f).label)!).push(`${l.sku} / ${l.warehouse}`); };
  for (const l of ctx.lines) {
    const rev = l.findings.filter((f) => f.severity === 'review');
    if (!rev.length) { included.push(l); continue; }
    const own = decisions.skus?.[l.sku]?.stock ?? decisions.skus?.[l.sku.toLowerCase()]?.stock;
    const gatedOnly = rev.every(ackOf);
    if (gatedOnly) {
      // settled by the acknowledgement(s) alone; the owner may still exclude the line by name
      if (own === 'exclude' || (!own && decisions.reviewDefault === 'exclude' && !rev.every(ackGiven))) { excluded.push({ line: l, reason: 'excluded by the owner', codes: rev.map((f) => f.code) }); continue; }
      if (rev.every(ackGiven)) { included.push(l); continue; }
      needAck(l, rev);
      continue;
    }
    // a cost difference on an existing item is settled by updating its master data (cost) — an explicit owner decision
    const updating = [...Object.entries(decisions.skus ?? {})].some(([k, v]) => k.trim().toLowerCase() === l.sku.toLowerCase() && v?.master === 'update');
    if (updating && rev.every((f) => f.code === 'COST_DIFFERS')) { included.push(l); continue; }
    const allowImport = rev.every((f) => f.options?.includes('import'));
    let choice: 'import' | 'exclude' | undefined = own;
    if (!choice && decisions.reviewDefault === 'exclude') choice = 'exclude';
    if (!choice && decisions.reviewDefault === 'import-where-allowed') choice = allowImport ? 'import' : 'exclude';
    if (!choice) { undecided.push(`${l.sku} / ${l.warehouse}`); continue; }
    if (choice === 'import' && !allowImport) throw new DecisionsRequired('IMPORT_NOT_ALLOWED', `${l.sku} in ${l.warehouse} cannot be imported (${rev.map((f) => f.code).join(', ')}); it can only be excluded.`);
    if (choice === 'import') { needAck(l, rev); included.push(l); }
    else excluded.push({ line: l, reason: 'excluded by the owner', codes: rev.map((f) => f.code) });
  }
  if (missingAck.size || (a.duplicateBarcodes.length && !decisions.acknowledgeDuplicateBarcodes && !a.blocks.length)) {
    const items = [...missingAck].map(([label, who]) => `"${label}" (${who.length} line(s), e.g. ${who.slice(0, 3).join('; ')})`);
    if (a.duplicateBarcodes.length && !decisions.acknowledgeDuplicateBarcodes) items.push(`"${ACK.barcodes.label}" (${a.duplicateBarcodes.length} barcode(s))`);
    throw new DecisionsRequired('ACKNOWLEDGEMENT_REQUIRED', 'Please acknowledge before posting: ' + items.map((x) => x.split(' (')[0]).join('; ') + '.', items);
  }
  if (undecided.length) throw new DecisionsRequired('DECISIONS_REQUIRED', `${undecided.length} stock line(s) need an owner decision before posting.`, undecided.slice(0, 50));
  const masterUpdate = new Set<string>();
  for (const [sku, d] of Object.entries(decisions.skus ?? {})) if (d?.master === 'update') masterUpdate.add(sku.trim().toLowerCase());
  const warehouseMap: Plan['warehouseMap'] = new Map();
  for (const w of ctx.analysis.warehouses) {
    if (!included.some((l) => lc(l.warehouse) === lc(w.code))) continue;
    const d = decisions.warehouses?.[w.code] ?? w.suggested;
    if (d.mode === 'map') {
      const dest = ctx.destWarehouses.find((x: any) => String(x.id) === d.warehouseId);
      if (!dest) throw new DecisionsRequired('STORE_UNKNOWN', `Store "${w.code}" was mapped to a store that does not exist on this PC.`);
      warehouseMap.set(lc(w.code), { mode: 'map', warehouseId: String(dest.id), name: String(dest.name) });
    } else {
      const pw = ctx.parsed.warehouses.find((x) => lc(String(x.code)) === lc(w.code))!;
      if (ctx.destWarehouses.some((x: any) => lc(String(x.code)) === lc(w.code))) throw new DecisionsRequired('STORE_EXISTS', `A store with code ${w.code} already exists on this PC; map to it instead of creating it.`);
      warehouseMap.set(lc(w.code), { mode: 'create', name: String(pw.name), location: pw.location });
    }
  }
  for (const l of included) l.included = true;
  return { included, excluded, masterUpdate, warehouseMap };
}
