/**
 * Pull bootstrap/delta from server into IndexedDB; push unified sync_queue (sales).
 */

import { saleQueueAllowed, syncMirrorAllowed } from './browserQueue';
import { canReachServer } from '../config/connectivity';
import { notifySyncIssuesChanged } from './syncIssues';
import { shopApi } from '../services/shopApi';
import { apiClient } from '../services/apiClient';
import {
  applyBootstrapPayload,
  applySyncChangesPayload,
  ensureOfflineMirrorForTenant,
  getAllLocalSkus,
  getSyncMeta,
  getPendingSyncJobs,
  resetAbandonedSyncingJobs,
  updateSyncJob,
  removeSyncJob,
  type SyncBootstrapPayload,
  type SyncChangesPayload,
} from './localDb';
import { fetchAndCacheImage } from '../services/imageCache';
import { getFullImageUrl } from '../config/apiUrl';
import { isPosDesktopClient } from '../utils/isPosDesktopClient';
import { perfMark, perfMeasure, debugTrace } from '../utils/perfTrace';
import { withOutboxLock } from './outboxLock';

export type CatalogSyncMode = 'bootstrap' | 'delta' | 'skipped';

export type CatalogSyncResult = {
  mode: CatalogSyncMode;
  skuDeltaCount: number;
  /** Delta/bootstrap SKU rows for in-memory patch (avoid full IDB reload). */
  skuRows: Record<string, unknown>[];
};

let lastCatalogSyncResult: CatalogSyncResult | null = null;

export function consumeLastCatalogSyncResult(): CatalogSyncResult | null {
  const r = lastCatalogSyncResult;
  lastCatalogSyncResult = null;
  return r;
}

export function isBrowserOnline(): boolean {
  return canReachServer();
}

async function getAuthTenantHeadersOk(): Promise<boolean> {
  try {
    const tid = typeof localStorage !== 'undefined' ? localStorage.getItem('tenant_id') : null;
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('auth_token') : null;
    return Boolean(tid && token);
  } catch {
    return false;
  }
}

/** Prefetch product images after sync (throttled). Skipped on desktop POS during bootstrap to keep UI responsive. */
export async function prefetchSkuImagesThrottled(maxImages = 40, delayMs = 40): Promise<void> {
  if (isPosDesktopClient() && maxImages > 12) {
    maxImages = 12;
    delayMs = 80;
  }
  const skus = await getAllLocalSkus();
  let n = 0;
  for (const row of skus) {
    if (n >= maxImages) break;
    const path = row.image_url as string | undefined;
    if (!path || typeof path !== 'string') continue;
    const full = getFullImageUrl(path);
    if (!full) continue;
    await fetchAndCacheImage(full, path).catch(() => {});
    n++;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
}

export async function runSyncBootstrap(): Promise<CatalogSyncResult> {
  if (!isBrowserOnline() || !(await getAuthTenantHeadersOk())) {
    return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  }
  perfMark('sync:bootstrap');
  debugTrace('sync:bootstrap:start');
  const raw = (await shopApi.getSyncBootstrap()) as SyncBootstrapPayload;
  if (!raw?.serverTime || !raw.skus) {
    return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  }
  const skuRows = ((raw.skus?.items ?? []) as Record<string, unknown>[]).filter((x) => x?.id);
  const rowCount = skuRows.length;
  await applyBootstrapPayload(raw);
  if (rowCount < 400) {
    prefetchSkuImagesThrottled().catch(() => {});
  }
  perfMeasure('sync:bootstrap', 'sync:bootstrap', { rows: rowCount });
  debugTrace('sync:bootstrap:done', { rows: rowCount });
  return { mode: 'bootstrap', skuDeltaCount: rowCount, skuRows };
}

export async function runSyncDelta(): Promise<CatalogSyncResult> {
  if (!isBrowserOnline() || !(await getAuthTenantHeadersOk())) {
    return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  }
  const since = (await getSyncMeta('last_delta_sync_at')) || undefined;
  debugTrace('sync:delta:start', { since: since ?? 'epoch' });
  perfMark('sync:delta');
  const raw = (await shopApi.getSyncChanges(since ?? undefined)) as SyncChangesPayload;
  if (!raw?.serverTime) {
    return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  }
  const skuRows = ((raw.skus_delta?.items ?? []) as Record<string, unknown>[]).filter((x) => x?.id);
  const rowCount = skuRows.length;
  debugTrace('sync:delta:response', {
    skuDeltaCount: rowCount,
    productsChanged: Array.isArray(raw.products) ? raw.products.length : 0,
    inventoryChanged: Array.isArray(raw.inventory) ? raw.inventory.length : 0,
  });
  perfMark('sync:delta:idb-apply', { rows: rowCount });
  await applySyncChangesPayload(raw);
  perfMeasure('sync:delta:idb-apply', 'sync:delta:idb-apply', { rows: rowCount });
  if (rowCount > 0 && rowCount < 80) {
    prefetchSkuImagesThrottled(Math.min(24, rowCount)).catch(() => {});
  }
  perfMeasure('sync:delta', 'sync:delta', { rows: rowCount });
  debugTrace('sync:delta:done', { rows: rowCount });
  return { mode: 'delta', skuDeltaCount: rowCount, skuRows };
}

/**
 * If local SKU mirror is empty, run bootstrap; otherwise delta.
 * Call after successful login.
 */
export async function runPullRestoreOrDelta(): Promise<CatalogSyncResult> {
  if (!isBrowserOnline() || !(await getAuthTenantHeadersOk())) {
    return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  }
  const tid = typeof localStorage !== 'undefined' ? localStorage.getItem('tenant_id') : null;
  if (!tid) return { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };

  const cleared = await ensureOfflineMirrorForTenant(tid);
  const local = await getAllLocalSkus();
  if (cleared || local.length === 0) {
    return runSyncBootstrap();
  }
  return runSyncDelta();
}

function jobDependsMet(job: { dependsOnLocalId?: string }, completed: Set<string>): boolean {
  if (!job.dependsOnLocalId) return true;
  return completed.has(job.dependsOnLocalId);
}

/**
 * One run at a time across tabs (CB-2). A sale left SYNCING by a closed page is sent again: the server answers a
 * repeated sale number with the existing sale (duplicate: true), so it is recorded once.
 */
export function processUnifiedOutbox(): Promise<{ processed: number; succeeded: number; failed: number }> {
  // Simple / Network (Option A): queued sales are never replayed automatically; older ones are recovered by the owner.
  if (!saleQueueAllowed()) return Promise.resolve({ processed: 0, succeeded: 0, failed: 0 });
  return withOutboxLock('sales', processUnifiedOutboxLocked);
}

async function processUnifiedOutboxLocked(): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
}> {
  await resetAbandonedSyncingJobs();
  const initial = await getPendingSyncJobs();
  let succeeded = 0;
  let failed = 0;
  const completed = new Set<string>();
  // Each job is sent at most once per run: a refusal is not re-sent in the same run (a closed-shift sale was sent 64
  // times in a row). It is tried again on the next run, or not at all once the server holds or declines it.
  const attempted = new Set<string>();

  for (let safety = 0; safety < 64; safety++) {
    if (!isBrowserOnline()) break;
    const wave = await getPendingSyncJobs();
    if (wave.length === 0) break;

    let progressed = false;
    for (const job of wave) {
      if (!isBrowserOnline()) break;
      if (!jobDependsMet(job, completed)) continue;
      if (attempted.has(job.localId)) continue;
      attempted.add(job.localId);

      await updateSyncJob(job.localId, { syncStatus: 'SYNCING' });
      // The account may have changed while IndexedDB was committing the claim.
      if (!job.tenantId || job.tenantId !== apiClient.getTenantId()) return { processed: initial.length, succeeded, failed };
      try {
        if (job.entityType === 'sale') {
          const body = JSON.parse(job.payloadJson) as Record<string, unknown>;
          const res = (await apiClient.post('/shop/sales', body)) as {
            id?: string;
            barcode_value?: string;
            duplicate?: boolean;
          };
          const id = res?.id;
          if (!id) {
            throw new Error('Sale sync rejected: no id');
          }
          await removeSyncJob(job.localId);
          completed.add(job.localId);
          succeeded++;
          progressed = true;
          continue;
        }

        await updateSyncJob(job.localId, {
          syncStatus: 'FAILED',
          lastError: `Unknown entity: ${job.entityType}`,
          retryCount: job.retryCount + 1,
        });
        failed++;
        progressed = true;
      } catch (err: any) {
        const message = err?.error ?? err?.message ?? 'Sync failed';
        // The server keeps a queued sale no drawer can take (its shift closed) for the owner: HELD, re-checked each run;
        // the owner declined it: DECLINED, never sent again. Both stay listed under "Changes not saved".
        const code = String(err?.code ?? err?.data?.code ?? '');
        const status = ['DRAWER_CLOSED','DRAWER_MISMATCH','DRAWER_NOT_FOUND'].includes(code) ? 'BLOCKED'
          : code === 'SALE_HELD_FOR_REVIEW' ? 'HELD' : code === 'SALE_DECLINED' ? 'DECLINED' : 'FAILED';
        await updateSyncJob(job.localId, {
          syncStatus: status,
          lastError: String(message),
          retryCount: job.retryCount + 1,
        });
        if (status !== 'FAILED') notifySyncIssuesChanged();
        failed++;
        progressed = true;
      }
    }

    if (!progressed) break;
  }

  return { processed: initial.length, succeeded, failed };
}

/**
 * Full round: push queued sales/mutations first so PostgreSQL updates immediately,
 * then pull catalog delta (can be slow; callers may run this in the background).
 */
export async function runFullOfflineSyncRound(): Promise<void> {
  if (!syncMirrorAllowed()) return;
  if (!isBrowserOnline()) return;
  await processUnifiedOutbox().catch(() => {});
  await runPullRestoreOrDelta().catch(() => ({ mode: 'skipped' as const, skuDeltaCount: 0, skuRows: [] }));
}

function dispatchCatalogSyncFinished(result: CatalogSyncResult): void {
  lastCatalogSyncResult = result;
  if (typeof window !== 'undefined') {
    debugTrace('sync:catalog-done:dispatch', {
      mode: result.mode,
      skuDeltaCount: result.skuDeltaCount,
    });
    window.dispatchEvent(
      new CustomEvent('myshop:sync:catalog-done', {
        detail: { mode: result.mode, skuDeltaCount: result.skuDeltaCount },
      })
    );
  }
}

/** Like runPullRestoreOrDelta but notifies listeners when finished (for refreshing “last sync” UI). */
export async function runPullRestoreOrDeltaInBackground(): Promise<void> {
  if (!isBrowserOnline()) return;
  let result: CatalogSyncResult = { mode: 'skipped', skuDeltaCount: 0, skuRows: [] };
  try {
    result = await runPullRestoreOrDelta();
  } finally {
    dispatchCatalogSyncFinished(result);
  }
}

let backgroundSyncInFlight: Promise<void> | null = null;

/**
 * Flush outbox first (fast — writes queued sales to PostgreSQL), then end "Syncing" UI.
 * Catalog bootstrap/delta can take a long time; it runs after without blocking the banner.
 * Concurrent callers await the same run so intervals and focus handlers do not double-sync.
 */
export async function runBackgroundSync(): Promise<void> {
  if (!syncMirrorAllowed()) return; // offline editions read from the API; no browser mirror, no replay
  if (!isBrowserOnline()) return;
  if (backgroundSyncInFlight) return backgroundSyncInFlight;

  backgroundSyncInFlight = (async () => {
    debugTrace('sync:background:start');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('myshop:sync:start'));
    }
    try {
      await processUnifiedOutbox().catch(() => {});
    } finally {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('myshop:sync:done'));
      }
    }
    void runPullRestoreOrDeltaInBackground().catch(() => {});
  })().finally(() => {
    backgroundSyncInFlight = null;
  });

  return backgroundSyncInFlight;
}
