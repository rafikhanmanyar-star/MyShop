/**
 * Short-lived cache of the paginated inventory SKU list (it saves repeat loads when the tabs are switched).
 *
 * 1.2.14: it lives in its own module so that every committed change can clear it (see `dailyReportNotify`). A sales return restocked the
 * shelf but never cleared this cache, so the Items / POS lists showed the old stock for up to the TTL even when the screen reloaded
 * immediately. A list computed before a change can no longer be stored after it (version check).
 */
const TTL_MS = 25_000;
const MAX_KEYS = 40;

interface Entry { expiresAt: number; payload: unknown }
const entries = new Map<string, Entry>();
const versions = new Map<string, number>();

/** The tenant a cache key belongs to: keys are `<tenantId>:<page>:...`. */
const tenantOf = (key: string): string => key.slice(0, key.indexOf(':'));

export const inventoryListVersion = (tenantId: string): number => versions.get(tenantId) ?? 0;

export function getInventorySkuList<T>(key: string): T | null {
  const hit = entries.get(key);
  return hit && hit.expiresAt > Date.now() ? (hit.payload as T) : null;
}

/** Store only if nothing changed since `startedAt` (the tenant's version read before the query began). */
export function storeInventorySkuList(key: string, payload: unknown, startedAt: number): boolean {
  if (inventoryListVersion(tenantOf(key)) !== startedAt) return false;
  while (entries.size >= MAX_KEYS) {
    const first = entries.keys().next().value;
    if (first === undefined) break;
    entries.delete(first);
  }
  entries.set(key, { expiresAt: Date.now() + TTL_MS, payload });
  return true;
}

export function invalidateInventorySkuListCache(tenantId: string): void {
  versions.set(tenantId, inventoryListVersion(tenantId) + 1);
  const prefix = `${tenantId}:`;
  for (const k of [...entries.keys()]) if (k.startsWith(prefix)) entries.delete(k);
}
