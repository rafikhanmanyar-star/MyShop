import { getDatabaseService } from './databaseService.js';
import { invalidateDashboardOverview } from './dashboardOverviewCache.js';
import { invalidateInventorySkuListCache } from './inventorySkuListCache.js';

export type RealtimeNotifyType =
  | 'daily_report_updated'
  | 'sales_return_created'
  | 'inventory_updated'
  | 'sale_created'
  | 'settings_edit_lock_changed';

/**
 * Announce that committed data changed: PostgreSQL NOTIFY for multi-user daily report refresh and realtime shop events (SSE clients LISTEN).
 *
 * 1.2.14: this is also the ONE place that drops the server's read caches (Dashboard overview, inventory SKU list). Every service calls it
 * after its transaction committed, so a screen that reloads on the announcement can never be served numbers from before the change. The
 * drop is synchronous (before the first await), so it has happened before the request that made the change gets its answer.
 */
export async function notifyDailyReportUpdated(
  tenantId: string,
  eventType: RealtimeNotifyType = 'daily_report_updated'
): Promise<void> {
  if (eventType !== 'settings_edit_lock_changed') {
    invalidateDashboardOverview(tenantId);
    invalidateInventorySkuListCache(tenantId);
  }
  const db = getDatabaseService();
  if (db.getType() !== 'postgres') return;
  try {
    await db.execute(`SELECT pg_notify('daily_report_updated', $1)`, [
      JSON.stringify({ type: eventType, tenantId }),
    ]);
  } catch (e) {
    console.warn('[dailyReport] pg_notify failed:', e);
  }
}
