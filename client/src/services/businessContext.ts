/**
 * Business context saved on this computer: which branch is selected, which terminal is assigned, and the offline copies of the shop's catalogue.
 * All of it refers to records of the shop's data AS IT WAS. When the shop's data is replaced (Full Shop Restore, Restore previous state, a whole-database
 * restore) those records may be gone, and the profile of the desktop app keeps them across restarts and across uninstall/reinstall (the app's own profile
 * folder is not part of the installation). So the application itself validates what it saved:
 *
 *   - after a restore the screen drops the saved selections before it reloads (`onShopDataReplaced`);
 *   - on every start (after sign-in) `reconcileBusinessContext` compares the service's data epoch with the one this profile last saw (a different epoch
 *     = the data was replaced: the offline copies are dropped and rebuilt) and checks that the saved branch / terminal still exist in the shop.
 *     A saved value that is still valid is left exactly as it is;
 *   - a request that is rejected with INVALID_BRANCH heals itself once (services/apiClient.ts).
 * Local sign-in and harmless preferences (theme, layout) are never touched. A branch is recognised by its ID only, never by its name.
 */
import { clearOfflineMirrorStores } from '../offline/localDb';
import { getApiBaseUrl } from '../config/apiUrl';
import { apiClient } from './apiClient';
import { BRANCH_INVALID_EVENT } from './contextEvents';
import { clearAppContextBranch } from './appContext';
import { openPosOfflineDb } from './posOfflineDb';

const EPOCH_KEY = 'myshop.dataEpoch';
const TERMINAL_KEY = 'pos_assigned_terminal_id';
/** Derived copies of the shop's data in the POS offline database. NOT the pending offline sales / purchases / categories: those are the owner's unsent work. */
const DERIVED_STORES = ['categories', 'dashboard', 'branches', 'terminals', 'accounting', 'procurement'];

const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };

/** Forget the saved branch (memory and profile). */
export function clearSavedBranch(): void {
  apiClient.setBranchId(null);
  clearAppContextBranch();
}

/** Forget every saved selection that points at a business record. */
export function clearBusinessSelections(): void {
  clearSavedBranch();
  safe(() => localStorage.removeItem(TERMINAL_KEY), undefined);
}

async function clearStores(names: string[]): Promise<void> {
  const db = await openPosOfflineDb();
  try {
    for (const name of names) {
      if (!db.objectStoreNames.contains(name)) continue;
      await new Promise<void>((resolve, reject) => {
        const t = db.transaction(name, 'readwrite');
        t.objectStore(name).clear();
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    }
  } finally {
    db.close();
  }
}

/** Drop the offline copies of the shop's data (they are rebuilt from the service). The unsent offline work is kept. */
export async function clearDerivedBusinessCaches(): Promise<void> {
  await clearOfflineMirrorStores().catch(() => undefined);
  await clearStores(DERIVED_STORES).catch(() => undefined);
  if (typeof caches !== 'undefined') await caches.delete('api-cache').catch(() => undefined);
}

/** The shop's data was just replaced: drop everything that referred to the old records. Call before reloading the screen. */
export async function onShopDataReplaced(): Promise<void> {
  clearBusinessSelections();
  await clearDerivedBusinessCaches();
  safe(() => localStorage.removeItem(EPOCH_KEY), undefined); // the next start re-reads the epoch
}

/** Reload the screen after the shop's data was replaced. */
export async function reloadAfterShopDataReplaced(): Promise<void> {
  await onShopDataReplaced();
  window.location.reload();
}

export interface ReconcileResult { epochChanged: boolean; branchCleared: boolean; terminalCleared: boolean }

/**
 * Run after sign-in on every start. Never throws: when the service cannot be asked, nothing is changed (the request-level self-heal still covers
 * a stale branch).
 */
export async function reconcileBusinessContext(): Promise<ReconcileResult> {
  const out: ReconcileResult = { epochChanged: false, branchCleared: false, terminalCleared: false };
  // 1. was the shop's data replaced since this profile last looked?
  try {
    const r = await fetch(`${getApiBaseUrl()}/health`, { cache: 'no-store' });
    const epoch = r.ok ? ((await r.json()) as { dataEpoch?: string }).dataEpoch : undefined;
    if (epoch) {
      const seen = safe(() => localStorage.getItem(EPOCH_KEY), null);
      if (seen !== epoch) {
        // first run of an epoch-aware app on this profile, or the data was replaced: the offline copies cannot be trusted
        out.epochChanged = true;
        await clearDerivedBusinessCaches();
        safe(() => localStorage.setItem(EPOCH_KEY, epoch), undefined);
      }
    }
  } catch { /* service not reachable: nothing to compare with */ }

  // 2. do the saved selections still exist in this shop? (asked without the saved branch, or the question itself would be rejected)
  const branchId = apiClient.getBranchId();
  if (branchId) {
    try {
      const list = await apiClient.getWithoutBranch<{ id: string }[]>('/shop/branches');
      if (Array.isArray(list) && !list.some((b) => b.id === branchId)) {
        clearSavedBranch();
        out.branchCleared = true;
        window.dispatchEvent(new CustomEvent(BRANCH_INVALID_EVENT, { detail: { stale: branchId } }));
      }
    } catch { /* unreachable: the request-level self-heal covers it */ }
  }
  const terminalId = safe(() => localStorage.getItem(TERMINAL_KEY), null);
  if (terminalId) {
    try {
      const list = await apiClient.getWithoutBranch<{ id: string }[]>('/shop/terminals');
      if (Array.isArray(list) && !list.some((t) => t.id === terminalId)) {
        safe(() => localStorage.removeItem(TERMINAL_KEY), undefined);
        out.terminalCleared = true;
      }
    } catch { /* unreachable */ }
  }
  return out;
}
