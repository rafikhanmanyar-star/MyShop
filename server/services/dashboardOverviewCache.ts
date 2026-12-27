/**
 * The Dashboard overview (`/shop/dashboard/overview`) is the one expensive aggregate the Dashboard asks for, so it is cached per tenant.
 *
 * 1.2.14: the cache used to be cleared only by a new sale and by a sale correction. A sales return, a purchase, an expense, a Khata
 * receipt ... left the old numbers (returns total, net revenue, low / out-of-stock counts) on screen for up to the whole TTL.
 * Now EVERY change announcement (`notifyDailyReportUpdated`, which runs after each committed write) clears it first, and a
 * computation that started before such a change can no longer store its (stale) answer afterwards.
 */
const TTL_MS = 60_000; // only a safety net now: changes invalidate it explicitly

interface Entry { expiresAt: number; payload: unknown }
const entries = new Map<string, Entry>();
const versions = new Map<string, number>();

export const overviewVersion = (tenantId: string): number => versions.get(tenantId) ?? 0;

export function getCachedOverview<T>(tenantId: string): T | null {
  const hit = entries.get(tenantId);
  return hit && hit.expiresAt > Date.now() ? (hit.payload as T) : null;
}

/** Store the answer only if nothing changed since `startedAt` (the version read before the query began). */
export function storeOverview(tenantId: string, payload: unknown, startedAt: number): boolean {
  if (overviewVersion(tenantId) !== startedAt) return false;
  entries.set(tenantId, { expiresAt: Date.now() + TTL_MS, payload });
  return true;
}

export function invalidateDashboardOverview(tenantId: string): void {
  versions.set(tenantId, overviewVersion(tenantId) + 1);
  entries.delete(tenantId);
}
