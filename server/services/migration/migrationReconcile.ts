/**
 * MyShop migration package — RECONCILIATION. Source (the package, as written by the exporter) against destination (what the posting wrote),
 * with PostgreSQL numeric for everything read from the database and scaled-integer (BigInt) arithmetic for everything computed here.
 * Never JavaScript floating point. PASS needs EVERY difference to be exactly zero.
 *
 * Identity checked for each measure:   source total (manifest)  =  imported by this posting  +  excluded by the owner
 * and the destination is read back and compared with what was imported, three ways for quantities: movement ledger, stock counter, batch layers.
 * Batches (1.2.10): the SOURCE batch-layer value is evidence and is checked against the ORIGINAL source batches (imported + excluded); what the destination must
 * equal exactly is the NORMALIZED migration batch value (the stale batches rebuilt to the stock count). The difference is recorded, never hidden.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fmt, fmtWide, mul, parseDec, sumDec, sumWide, type Dec, type Wide } from './decimal.js';
import { OPENING_STOCK_TYPE, canonDec, canonWide, sha256, type ParsedPackage, type PkgBatch } from './packageFormat.js';
import type { AnalysisContext, LineState, Plan } from './migrationAnalysis.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;

export interface Check { key: string; label: string; expected: string; actual: string; diff: string; ok: boolean }
export interface ReconciliationReport {
  result: 'PASS' | 'FAIL';
  generatedAt: string;
  packageId: string;
  contentHash: string;
  checks: Check[];
  quantities: { sku: string; store: string; expected: string; movement: string; counter: string; batches: string; ok: boolean }[];
  batches: { sku: string; store: string; batchNo: string; expiry: string | null; expectedQty: string; actualQty: string; expectedCost: string; actualCost: string; ok: boolean }[];
  images: { expected: number; linked: number; fileMatches: number; mismatches: { sku: string; why: string }[]; missingInPackage: { sku: string; reason?: string }[]; corruptInPackage: { sku: string; reason?: string }[]; skippedExistingSku: number };
  skuMasters: { checked: number; mismatches: { sku: string; field: string }[] };
  excluded: { sku: string; store: string; quantity: string; reportedValue: string; reasons: string[] }[];
  /** Three batch-layer values: what the source had (all of it), what the imported lines had, and what the destination holds after the rebuild to the stock count. */
  batchNormalization: {
    sourceOriginalValue: string; importedOriginalValue: string; importedNormalizedValue: string; importedDifference: string; excludedOriginalValue: string;
    linesRebuilt: number; batchesAffected: number;
    rows: { sku: string; store: string; kind: string; stock: string; originalBatchQty: string; difference: string; normalizedBatchQty: string; batchesAffected: number }[];
  };
  /** Negative stock preserved as-is: for correction in the business after the migration. */
  negativeStock: { sku: string; store: string; quantity: string; valueEffect: string }[];
  duplicateBarcodes: { barcode: string; skus: string[] }[];
  source: ParsedPackage['manifest']['totals'];
  notes: string[];
}

export const destBatchNo = (packageId: string, b: PkgBatch): string => {
  if (!b.synthetic) return String(b.batchNo);
  const no = String(b.batchNo);
  return /^MIG-NORM-/.test(no) ? `MIG-${packageId.slice(0, 8)}-N${no.replace(/^MIG-NORM-/, '')}` : `MIG-${packageId.slice(0, 8)}-${no.replace(/^MIG-OPEN-/, '')}`;
};

const d = (v: unknown): Dec => parseDec(v) ?? 0n;
const lc = (s: string) => s.trim().toLowerCase();

function check(list: Check[], key: string, label: string, expected: Dec | Wide, actual: Dec | Wide, wide = false): void {
  const e = wide ? canonWide(expected) : canonDec(expected);
  const a = wide ? canonWide(actual) : canonDec(actual);
  const diff = actual - expected;
  list.push({ key, label, expected: e, actual: a, diff: wide ? canonWide(diff) : canonDec(diff), ok: diff === 0n });
}
function checkCount(list: Check[], key: string, label: string, expected: number, actual: number): void {
  list.push({ key, label, expected: String(expected), actual: String(actual), diff: String(actual - expected), ok: expected === actual });
}

export interface ReconcileInput {
  tenantId: string;
  parsed: ParsedPackage;
  ctx: AnalysisContext;
  plan: Plan;
  uploadsRoot: string;
  /** Package SKU (lower case) -> picture file name the posting wrote for it, for SKUs whose picture was imported. */
  expectedImages: Map<string, { file: string; sha256: string }>;
  /** SKUs created or updated by this posting (their masters are compared). */
  mastersChecked: Set<string>;
}

export async function reconcile(q: Q, input: ReconcileInput): Promise<ReconciliationReport> {
  const { tenantId, parsed, ctx, plan } = input;
  const packageId = parsed.manifest.packageId;
  const checks: Check[] = [];
  const notes: string[] = [];
  const totals = parsed.manifest.totals;
  const activeSku = new Set(parsed.skus.filter((s) => s.active).map((s) => lc(s.sku)));

  // ---- expected, from the package and the owner's decisions ---------------------------------------------------------------------------
  const lineValue = (l: LineState): Wide => mul(l.onHand, l.unitCost);
  const batchesOf = (l: LineState) => l.batches; // what is posted (rebuilt to the stock count)
  const originalBatchesOf = (l: LineState) => l.originalBatches; // what the source had
  const batchVal = (b: PkgBatch): Wide => mul(d(b.remaining), d(b.cost));
  const inc = plan.included;
  const exc = plan.excluded.map((e) => e.line);
  const expQty = sumDec(inc.map((l) => l.onHand));
  const excQty = sumDec(exc.map((l) => l.onHand));
  const expReported = sumWide(inc.filter((l) => activeSku.has(lc(l.sku))).map(lineValue));
  const excReported = sumWide(exc.filter((l) => activeSku.has(lc(l.sku))).map(lineValue));
  const expAll = sumWide(inc.map(lineValue));
  const excAll = sumWide(exc.map(lineValue));
  const expLayer = sumWide(inc.flatMap(batchesOf).map(batchVal));
  const excLayer = sumWide(exc.flatMap(batchesOf).map(batchVal));
  const expBatchQty = sumDec(inc.flatMap(batchesOf).map((b) => d(b.remaining)));
  const excBatchQty = sumDec(exc.flatMap(batchesOf).map((b) => d(b.remaining)));
  const expBatchCount = inc.reduce((n, l) => n + l.batches.length, 0);
  const expLayerOrig = sumWide(inc.flatMap(originalBatchesOf).map(batchVal));
  const excLayerOrig = sumWide(exc.flatMap(originalBatchesOf).map(batchVal));
  const expBatchQtyOrig = sumDec(inc.flatMap(originalBatchesOf).map((b) => d(b.remaining)));
  const excBatchQtyOrig = sumDec(exc.flatMap(originalBatchesOf).map((b) => d(b.remaining)));
  const origBatchCount = inc.reduce((n, l) => n + l.originalBatches.length, 0) + exc.reduce((n, l) => n + l.originalBatches.length, 0);

  // identity: source = imported + excluded (nothing is lost or invented between the export and the posting)
  check(checks, 'identity.quantity', 'Total quantity: source = imported + excluded', d(totals.totalQuantity), expQty + excQty);
  check(checks, 'identity.reported', 'Reported inventory value: source = imported + excluded', d(totals.reportedValue) * 10n ** 6n, expReported + excReported, true);
  check(checks, 'identity.allItems', 'All-items value: source = imported + excluded', d(totals.allItemsValue) * 10n ** 6n, expAll + excAll, true);
  check(checks, 'identity.batchLayer', 'ORIGINAL source batch-layer value (evidence): source = its imported lines + excluded lines', d(totals.batchLayerValue) * 10n ** 6n, expLayerOrig + excLayerOrig, true);
  check(checks, 'identity.batchQuantity', 'ORIGINAL source batch quantity (evidence): source = imported + excluded', d(totals.batchQuantity), expBatchQtyOrig + excBatchQtyOrig);
  checkCount(checks, 'identity.batches', 'ORIGINAL source batches (evidence): source = imported + excluded', totals.batchCount, origBatchCount);

  // ---- destination ----------------------------------------------------------------------------------------------------------------------
  const skuItems = await q(`SELECT source_key, dest_id, detail FROM migration_package_items WHERE tenant_id = $1 AND package_id = $2 AND kind = 'sku'`, [tenantId, packageId]);
  const prodBySku = new Map<string, string>(skuItems.map((r: any) => [String(r.source_key), String(r.dest_id)]));
  const whMapId = (code: string): string => {
    const m = plan.warehouseMap.get(lc(code));
    if (!m) throw new Error(`no store mapping for ${code}`);
    if (m.mode === 'map') return m.warehouseId;
    return warehouseIdByCode.get(lc(code)) ?? '';
  };
  const warehouseIdByCode = new Map<string, string>(
    (await q(`SELECT source_key, dest_id FROM migration_package_items WHERE tenant_id = $1 AND package_id = $2 AND kind = 'warehouse'`, [tenantId, packageId])).map((r: any) => [String(r.source_key), String(r.dest_id)])
  );

  // SKU count: every SKU of the package exists here
  const present = prodBySku.size
    ? (await q(`SELECT COUNT(*)::int AS n FROM shop_products WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, [...prodBySku.values()]]))[0].n
    : 0;
  checkCount(checks, 'sku.count', 'SKU count: package = SKUs present here', parsed.skus.length, Number(present));
  checkCount(checks, 'sku.items', 'SKU count: package = SKUs recorded by this migration', parsed.skus.length, prodBySku.size);

  // per SKU/store quantities three ways
  const pairs = inc.map((l) => ({ line: l, product: prodBySku.get(lc(l.sku)) ?? '', store: whMapId(l.warehouse) }));
  const prodIds = pairs.map((p) => p.product);
  const storeIds = pairs.map((p) => p.store);
  const moves = new Map<string, Dec>();
  const counters = new Map<string, { qty: Dec; reserved: Dec }>();
  if (pairs.length) {
    for (const r of await q(
      `SELECT product_id, warehouse_id, SUM(quantity)::text AS qty FROM shop_inventory_movements WHERE tenant_id = $1 AND reference_id = $2 AND type = $3 GROUP BY 1, 2`,
      [tenantId, packageId, OPENING_STOCK_TYPE]
    )) moves.set(`${r.product_id}|${r.warehouse_id}`, d(r.qty));
    for (const r of await q(
      `SELECT i.product_id, i.warehouse_id, i.quantity_on_hand::text AS qty, i.quantity_reserved::text AS reserved FROM shop_inventory i
       JOIN unnest($2::text[], $3::text[]) AS t(product_id, warehouse_id) ON t.product_id = i.product_id AND t.warehouse_id = i.warehouse_id WHERE i.tenant_id = $1`,
      [tenantId, prodIds, storeIds]
    )) counters.set(`${r.product_id}|${r.warehouse_id}`, { qty: d(r.qty), reserved: d(r.reserved) });
  }
  const batchItems = await q(`SELECT dest_id FROM migration_package_items WHERE tenant_id = $1 AND package_id = $2 AND kind = 'batch'`, [tenantId, packageId]);
  const batchRows = batchItems.length
    ? await q(
        `SELECT id, product_id, warehouse_id, batch_no, expiry_date::text AS expiry, quantity_received::text AS received, quantity_remaining::text AS remaining, cost_price::text AS cost
         FROM inventory_batches WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, batchItems.map((r: any) => String(r.dest_id))]
      )
    : [];
  const batchSumByLine = new Map<string, Dec>();
  for (const b of batchRows) batchSumByLine.set(`${b.product_id}|${b.warehouse_id}`, (batchSumByLine.get(`${b.product_id}|${b.warehouse_id}`) ?? 0n) + d(b.remaining));
  const quantities: ReconciliationReport['quantities'] = pairs.map(({ line, product, store }) => {
    const k = `${product}|${store}`;
    const mv = moves.get(k) ?? 0n;
    const ct = counters.get(k)?.qty ?? 0n;
    const bs = batchSumByLine.get(k) ?? 0n;
    // the batches of a migrated line add up to its stock count (never negative: a negative position keeps no batch)
    const wantBatches = line.onHand > 0n ? line.onHand : 0n;
    return { sku: line.sku, store: line.warehouse, expected: canonDec(line.onHand), movement: canonDec(mv), counter: canonDec(ct), batches: canonDec(bs), ok: mv === line.onHand && ct === line.onHand && bs === wantBatches };
  });
  const badQty = quantities.filter((x) => !x.ok).length;
  checkCount(checks, 'qty.lines', 'SKU-by-SKU quantities (movement = stock counter = batches = package): lines that differ', 0, badQty);
  const actualMoved = sumDec([...moves.values()]);
  check(checks, 'qty.total', 'Total quantity imported: package = movement ledger', expQty, actualMoved);
  const actualCounter = sumDec([...counters.values()].map((c) => c.qty));
  check(checks, 'qty.counter', 'Total quantity imported: package = stock counters', expQty, actualCounter);
  const reservedNonZero = [...counters.values()].filter((c) => c.reserved !== 0n).length;
  checkCount(checks, 'reserved.zero', 'Reserved quantity on migrated lines is 0 (mobile-order reservations are not migrated)', 0, reservedNonZero);

  // batches one by one: quantity, cost, expiry, batch number
  const expectedBatches = inc.flatMap((l) => l.batches.map((b) => ({ l, b, product: prodBySku.get(lc(l.sku)) ?? '', store: whMapId(l.warehouse) })));
  const byKey = new Map<string, any[]>();
  for (const r of batchRows) {
    const k = [r.product_id, r.warehouse_id, r.batch_no, r.expiry ?? '', canonDec(d(r.remaining)), canonDec(d(r.cost))].join('|');
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(r);
  }
  const batches: ReconciliationReport['batches'] = [];
  for (const e of expectedBatches) {
    const k = [e.product, e.store, destBatchNo(packageId, e.b), e.b.expiry ?? '', canonDec(d(e.b.remaining)), canonDec(d(e.b.cost))].join('|');
    const hit = byKey.get(k)?.shift();
    batches.push({
      sku: e.l.sku, store: e.l.warehouse, batchNo: destBatchNo(packageId, e.b), expiry: e.b.expiry, expectedQty: canonDec(d(e.b.remaining)), actualQty: hit ? canonDec(d(hit.remaining)) : '—',
      expectedCost: canonDec(d(e.b.cost)), actualCost: hit ? canonDec(d(hit.cost)) : '—', ok: !!hit,
    });
  }
  checkCount(checks, 'batch.rows', 'Batches matched one by one (batch no, expiry, quantity, cost): batches that differ or are missing', 0, batches.filter((x) => !x.ok).length);
  checkCount(checks, 'batch.rebuilt', 'Every migrated line: its (rebuilt) batches add up to its stock count, never more, none for stock 0 or negative', 0, inc.filter((l) => sumDec(l.batches.map((b) => d(b.remaining))) !== (l.onHand > 0n ? l.onHand : 0n)).length);
  checkCount(checks, 'batch.count', 'Batch count: normalized migration batches = destination', expBatchCount, batchRows.length);
  const actualBatchQty = sumDec(batchRows.map((r: any) => d(r.remaining)));
  check(checks, 'batch.quantity', 'Batch quantity: normalized migration batches = destination', expBatchQty, actualBatchQty);
  // the layer value in SQL numeric (quantity x cost per batch, summed by the database)
  const layerSql = batchItems.length
    ? (await q(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, batchItems.map((r: any) => String(r.dest_id))]))[0].v
    : '0';
  check(checks, 'batch.layer', 'Batch-layer value: NORMALIZED migration batch value = destination', expLayer, d(layerSql) * 10n ** 6n, true);
  const extraBatches = prodIds.length
    ? (await q(`SELECT COUNT(*)::int AS n FROM inventory_batches WHERE tenant_id = $1 AND product_id = ANY($2::text[])`, [tenantId, prodIds]))[0].n
    : 0;
  checkCount(checks, 'batch.extra', 'No other batches exist for the migrated SKUs', batchRows.length, Number(extraBatches));

  // reported inventory value and all-items value, in the way the system's own reports compute them
  const valueSql = async (activeOnly: boolean) =>
    pairs.length
      ? (await q(
          `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v
           FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
           JOIN unnest($2::text[], $3::text[]) AS t(product_id, warehouse_id) ON t.product_id = i.product_id AND t.warehouse_id = i.warehouse_id
           WHERE i.tenant_id = $1 ${activeOnly ? 'AND p.is_active = TRUE' : ''}`,
          [tenantId, prodIds, storeIds]
        ))[0].v
      : '0';
  check(checks, 'value.reported', 'Reported inventory value (quantity x cost, active items): package = destination', expReported, d(await valueSql(true)) * 10n ** 6n, true);
  check(checks, 'value.allItems', 'All-items inventory value: package = destination', expAll, d(await valueSql(false)) * 10n ** 6n, true);

  // the accounting entry (reported basis, rounded once to 2 decimals)
  const journal = (await q(`SELECT dest_id FROM migration_package_items WHERE tenant_id = $1 AND package_id = $2 AND kind = 'journal'`, [tenantId, packageId]))[0];
  const cents = (w: Wide): Dec => { const step = 10n ** 10n; let qv = w / step; if (w % step >= step / 2n) qv += 1n; return qv * 10n ** 4n; };
  const expJournal = cents(expReported);
  let actualJournal = 0n;
  if (journal) {
    const r = (await q(
      `SELECT COALESCE(SUM(le.debit), 0)::text AS dr, COALESCE(SUM(le.credit), 0)::text AS cr FROM ledger_entries le WHERE le.tenant_id = $1 AND le.journal_entry_id = $2`,
      [tenantId, String(journal.dest_id)]
    ))[0];
    actualJournal = d(r.dr);
    checkCount(checks, 'journal.balanced', 'The accounting entry balances (debits = credits)', 0, Number(d(r.dr) - d(r.cr) === 0n ? 0 : 1));
  }
  check(checks, 'journal.amount', 'Accounting entry (Dr Merchandise Inventory / Cr Opening Balance Equity) = reported value, rounded once to 2 decimals', expJournal, actualJournal);
  const rounding = expJournal * 10n ** 6n - expReported;
  if (rounding !== 0n) notes.push(`The accounting entry is the reported value rounded once to 2 decimals: ${fmt(expJournal, 2)} (exact value ${fmtWide(expReported, 4)}; rounding ${fmtWide(rounding, 4)}).`);
  const inactiveImported = inc.filter((l) => !activeSku.has(lc(l.sku)));
  if (inactiveImported.length) notes.push(`${inactiveImported.length} stock line(s) of inactive SKUs were imported: they are in the all-items value but, like all inactive items, outside the reported inventory value and outside the accounting entry.`);
  const reservedSource = d(totals.reservedNotMigrated);
  if (reservedSource !== 0n) notes.push(`The source had ${canonDec(reservedSource)} units reserved by mobile orders; reservations are not migrated (reserved quantity is set to 0 here).`);

  // ---- SKU masters of the SKUs this posting created or updated ------------------------------------------------------------------------
  const masterRows = input.mastersChecked.size
    ? await q(
        `SELECT sku, name, barcode, unit, cost_price::text AS cost_price, average_cost::text AS average_cost, retail_price::text AS retail_price, tax_rate::text AS tax_rate, reorder_point, is_active, image_url FROM shop_products
         WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, [...input.mastersChecked].map((k) => prodBySku.get(k)).filter(Boolean)]
      )
    : [];
  const masterMismatch: { sku: string; field: string }[] = [];
  const pkgSku = new Map(parsed.skus.map((s) => [lc(s.sku), s]));
  for (const r of masterRows) {
    const s = pkgSku.get(lc(String(r.sku)));
    if (!s) continue;
    const cmp: [string, boolean][] = [
      ['name', String(r.name) === s.name], ['barcode', (r.barcode ?? null) === (s.barcode ?? null)], ['unit', (r.unit ?? 'pcs') === s.unit],
      ['cost price', d(r.cost_price) === d(s.costPrice)], ['average cost', d(r.average_cost) === d(s.averageCost)], ['retail price', d(r.retail_price) === d(s.retailPrice)],
      ['tax rate', d(r.tax_rate) === d(s.taxRate)], ['reorder point', Number(r.reorder_point) === Number(s.reorderPoint)], ['active', (r.is_active !== false) === s.active],
    ];
    for (const [field, ok] of cmp) if (!ok) masterMismatch.push({ sku: s.sku, field });
  }
  checkCount(checks, 'sku.masters', 'SKU master data (name, barcode, unit, prices, tax, reorder point, active) equals the package for created/updated SKUs: fields that differ', 0, masterMismatch.length);

  // ---- pictures ------------------------------------------------------------------------------------------------------------------------------
  const imageMismatches: { sku: string; why: string }[] = [];
  let linked = 0;
  let fileMatches = 0;
  const imgProducts = [...input.expectedImages.keys()].map((k) => prodBySku.get(k)).filter(Boolean) as string[];
  const imgRows = imgProducts.length ? await q(`SELECT id, sku, image_url FROM shop_products WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, imgProducts]) : [];
  const byId = new Map(imgRows.map((r: any) => [String(r.id), r]));
  for (const [skuKey, exp] of input.expectedImages) {
    const row = byId.get(prodBySku.get(skuKey) ?? '');
    const sku = pkgSku.get(skuKey)?.sku ?? skuKey;
    if (!row?.image_url) { imageMismatches.push({ sku, why: 'the SKU has no picture reference' }); continue; }
    linked += 1;
    const url = String(row.image_url);
    if (!url.startsWith('/uploads/product/') || /^https?:|[A-Za-z]:\\/.test(url)) { imageMismatches.push({ sku, why: 'the picture reference is not a local file of this PC' }); continue; }
    const file = path.resolve(input.uploadsRoot, 'product', path.basename(url));
    try {
      if (sha256(fs.readFileSync(file)) === exp.sha256) fileMatches += 1;
      else imageMismatches.push({ sku, why: 'the picture file differs from the package picture' });
    } catch {
      imageMismatches.push({ sku, why: 'the picture file is missing on this PC' });
    }
  }
  checkCount(checks, 'image.linked', 'Pictures: SKUs that should have a picture and have one', input.expectedImages.size, linked);
  checkCount(checks, 'image.files', 'Pictures: files on this PC identical (SHA-256) to the package pictures', input.expectedImages.size, fileMatches);
  const skippedExisting = parsed.images.filter((i) => i.status === 'included' && !input.expectedImages.has(lc(i.sku))).length;

  const excluded = plan.excluded.map(({ line, codes }) => ({
    sku: line.sku, store: line.warehouse, quantity: canonDec(line.onHand),
    reportedValue: activeSku.has(lc(line.sku)) ? canonWide(lineValue(line)) : '0', reasons: codes,
  }));
  if (excluded.length) notes.push(`${excluded.length} stock line(s) were excluded by the owner and are NOT in the destination; the identity checks above account for them exactly.`);

  const normRows = inc.filter((l) => l.norm).map((l) => ({
    sku: l.sku, store: l.warehouse, kind: l.norm!.kind, stock: canonDec(l.norm!.stock), originalBatchQty: canonDec(l.norm!.originalQty), difference: canonDec(l.norm!.difference),
    normalizedBatchQty: canonDec(l.norm!.normalizedQty), batchesAffected: l.norm!.batchesAffected,
  }));
  const batchNormalization: ReconciliationReport['batchNormalization'] = {
    sourceOriginalValue: canonWide(d(totals.batchLayerValue) * 10n ** 6n), importedOriginalValue: canonWide(expLayerOrig), importedNormalizedValue: canonWide(expLayer),
    importedDifference: canonWide(expLayer - expLayerOrig), excludedOriginalValue: canonWide(excLayerOrig), linesRebuilt: normRows.length, batchesAffected: normRows.reduce((n, r) => n + r.batchesAffected, 0), rows: normRows,
  };
  if (normRows.length) notes.push(`${normRows.length} line(s) had stale batches that were rebuilt to the source stock count (acknowledged by the owner): original batch-layer value of the imported lines ${batchNormalization.importedOriginalValue}, normalized ${batchNormalization.importedNormalizedValue}, difference ${batchNormalization.importedDifference}. The stock count, the cost basis and the reported inventory value are unchanged.`);
  const negativeStock = inc.filter((l) => l.onHand < 0n).map((l) => ({ sku: l.sku, store: l.warehouse, quantity: canonDec(l.onHand), valueEffect: canonWide(lineValue(l)) }));
  if (negativeStock.length) notes.push(`${negativeStock.length} line(s) carry NEGATIVE stock exactly as the source has it (kept in the movement, the stock count and the inventory value). They need a business correction after the migration.`);
  const ok = checks.every((c) => c.ok);
  return {
    result: ok ? 'PASS' : 'FAIL', generatedAt: new Date().toISOString(), packageId, contentHash: parsed.manifest.contentHash, checks, quantities, batches,
    images: {
      expected: input.expectedImages.size, linked, fileMatches, mismatches: imageMismatches,
      missingInPackage: parsed.images.filter((i) => i.status === 'missing').map((i) => ({ sku: i.sku, reason: i.reason })),
      corruptInPackage: parsed.images.filter((i) => i.status === 'corrupt').map((i) => ({ sku: i.sku, reason: i.reason })),
      skippedExistingSku: skippedExisting,
    },
    skuMasters: { checked: masterRows.length, mismatches: masterMismatch }, excluded, batchNormalization, negativeStock, duplicateBarcodes: ctx.analysis.duplicateBarcodes, source: totals, notes,
  };
}
