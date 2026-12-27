/**
 * MyShop migration package (1.2.9-uat): move the current product + stock state from one MyShop to another — SKU masters, product pictures,
 * quantities, costs and batches. Export: the owner, every edition. Preview / post / history: the owner, Simple / Network Main PC only.
 * Posting is all-or-nothing and reconciled to the last decimal on the server; this file only talks to it.
 */
import { apiClient } from './apiClient';

export type Severity = 'block' | 'review' | 'info';
export interface Finding { code: string; severity: Severity; message: string; sku?: string; warehouse?: string; barcode?: string; skus?: string[]; options?: ('import' | 'exclude')[] }
export interface NormalizationRow {
  sku: string; store: string; kind: 'trim' | 'zero' | 'negative' | 'shortfall'; stock: string; originalBatchQty: string; difference: string; normalizedBatchQty: string; batchesAffected: number;
  affected: { batchNo: string; before: string; after: string }[];
}
export interface ExistingSku { sku: string; name: string; destName: string; destId: string; diffs: string[]; hasStock: boolean; hasMovements: boolean; hasBatches: boolean; hasReserved: boolean }
export interface StoreChoice { code: string; name: string; used: boolean; suggested: { mode: 'map'; warehouseId: string; warehouseName: string } | { mode: 'create' } }

export interface MigrationAnalysis {
  packageId: string; contentHash: string; exportedAt: string; formatVersion: number;
  source: { edition: string; appVersion: string; schemaVersion: number; shopName: string };
  blocks: Finding[]; review: Finding[]; info: Finding[];
  duplicate: { samePackage: { postedAt: string; backup: string | null } | null; sameContent: { packageId: string; postedAt: string }[] };
  skus: { total: number; toCreate: number; existing: ExistingSku[] };
  images: { referenced: number; included: number; missing: number; corrupt: number; missingList: { sku: string; reason?: string }[] };
  stock: { lines: number; totalQuantity: string; reportedValue: string; allItemsValue: string; batches: number; batchLayerValue: string; syntheticBatches: number };
  warehouses: StoreChoice[];
  destStores: { id: string; code: string; name: string }[];
  /** Stale batches rebuilt to the stock count: the stock count, the cost basis and the reported value never change. */
  normalization: { linesAffected: number; batchesAffected: number; byKind: Record<string, number>; excessUnits: string; shortfallUnits: string; originalLayerValue: string; normalizedLayerValue: string; difference: string; rows: NormalizationRow[] };
  negativeStock: { sku: string; store: string; quantity: string; unitCost: string; valueEffect: string; staleBatchQty: string }[];
  duplicateBarcodes: { barcode: string; skus: string[] }[];
  /** What the owner must acknowledge before posting (exact wording). */
  acknowledgements: { key: AckKey; label: string; count: number }[];
  needsDecisions: number; canPost: boolean;
}

export type AckKey = 'acknowledgeBatchRebuild' | 'acknowledgeNegativeStock' | 'acknowledgeDuplicateBarcodes';

export interface MigrationDecisions {
  acknowledgeBatchRebuild?: boolean;
  acknowledgeNegativeStock?: boolean;
  acknowledgeDuplicateBarcodes?: boolean;
  skus?: Record<string, { stock?: 'import' | 'exclude'; master?: 'keep' | 'update' }>;
  reviewDefault?: 'exclude' | 'import-where-allowed';
  warehouses?: Record<string, { mode: 'map'; warehouseId: string } | { mode: 'create' }>;
  acknowledgeSameContent?: boolean;
}

export interface ReconCheck { key: string; label: string; expected: string; actual: string; diff: string; ok: boolean }
export interface ReconciliationReport {
  result: 'PASS' | 'FAIL'; generatedAt: string; packageId: string; contentHash: string; checks: ReconCheck[];
  quantities: { sku: string; store: string; expected: string; movement: string; counter: string; batches: string; ok: boolean }[];
  images: { expected: number; linked: number; fileMatches: number; mismatches: { sku: string; why: string }[]; missingInPackage: { sku: string; reason?: string }[]; corruptInPackage: { sku: string; reason?: string }[]; skippedExistingSku: number };
  excluded: { sku: string; store: string; quantity: string; reportedValue: string; reasons: string[] }[];
  batchNormalization?: { sourceOriginalValue: string; importedOriginalValue: string; importedNormalizedValue: string; importedDifference: string; excludedOriginalValue: string; linesRebuilt: number; batchesAffected: number };
  negativeStock?: { sku: string; store: string; quantity: string; valueEffect: string }[];
  duplicateBarcodes?: { barcode: string; skus: string[] }[];
  notes: string[];
}

export interface MigrationPostResult {
  packageId: string; result: 'PASS' | 'FAIL'; backup: string; report: ReconciliationReport;
  counts: { skusCreated: number; skusUpdated: number; skusKept: number; storesCreated: number; categoriesCreated: number; movements: number; batches: number; pictures: number };
}

export interface PostedPackage { package_id: string; source_shop: string | null; posted_at: string; result: 'PASS' | 'FAIL' | null; backup_filename: string | null }

/** Download the package made from this shop's current data. Returns the file name. */
export async function downloadMigrationPackage(): Promise<string> {
  const blob = await apiClient.getBlob('/shop/data/migration/export');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  return saveBlob(blob, `myshop-migration_${stamp}.zip`);
}

export function saveBlob(blob: Blob, name: string): string {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return name;
}

export function previewMigrationPackage(file: File): Promise<{ stagingId: string; analysis: MigrationAnalysis }> {
  return apiClient.post('/shop/data/migration/preview', file, { headers: { 'Content-Type': 'application/zip' } });
}

export function postMigrationPackage(stagingId: string, decisions: MigrationDecisions): Promise<MigrationPostResult> {
  return apiClient.post('/shop/data/migration/post', { stagingId, decisions });
}

export function listMigrationPackages(): Promise<PostedPackage[]> {
  return apiClient.get('/shop/data/migration/packages');
}

export function getMigrationPackage(packageId: string): Promise<{ report: ReconciliationReport | null }> {
  return apiClient.get(`/shop/data/migration/packages/${encodeURIComponent(packageId)}`);
}
