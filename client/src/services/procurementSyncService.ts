/**
 * Offline-first procurement sync: queue create purchase bill and record
 * supplier payment when offline; sync when online.
 */

import { procurementApi } from './shopApi';
import { canReachServer } from '../config/connectivity';
import { recordOnServer, writeQueueAllowed } from '../offline/browserQueue';
import {
  addPendingProcurement,
  getAllPendingProcurement,
  setPendingProcurementStatus,
  removePendingProcurement,
  getInterruptedProcurement,
  type PendingProcurementAction,
} from './procurementSyncStore';
import { setProcurementCache, getProcurementCache, getTenantId } from './procurementOfflineCache';
import { notifyShopInventoryChanged } from '../utils/shopInventoryEvents';
import { INTERRUPTED_TEXT, withOutboxLock } from '../offline/outboxLock';
import { isPermanentRejection, notifySyncIssuesChanged, rejectionMessage } from '../offline/syncIssues';

export function isOnline(): boolean {
  return canReachServer();
}

function isRetryableError(err: any): boolean {
  if (!err) return false;
  const status = err?.status;
  if (status === 0 || status === 502 || status === 503 || status === 504) return true;
  const msg = String(err?.error ?? err?.message ?? '').toLowerCase();
  return /unavailable|bad gateway|network|timed out|failed to fetch/i.test(msg);
}

async function refreshProcurementCache(): Promise<void> {
  const tenantId = getTenantId();
  if (!tenantId) return;
  try {
    const [bills, payments, apAging, inventoryVal] = await Promise.all([
      procurementApi.getPurchaseBills().catch(() => []),
      procurementApi.getSupplierPayments().catch(() => []),
      procurementApi.reports.apAging().catch(() => null),
      procurementApi.reports.inventoryValuation().catch(() => null),
    ]);
    await setProcurementCache(tenantId, {
      purchaseBills: Array.isArray(bills) ? bills : [],
      supplierPayments: Array.isArray(payments) ? payments : [],
      apAging: apAging ?? null,
      inventoryValuation: inventoryVal ?? null,
    });
  } catch {
    // ignore
  }
}

export async function createPurchaseBillOfflineFirst(payload: any): Promise<{
  synced: boolean;
  result?: any;
  localId?: string;
}> {
  // Simple / Network (Option A): the local API or the Main PC records it, or nothing is recorded. Never queued here.
  if (!writeQueueAllowed()) {
    const result = await recordOnServer(() => procurementApi.createPurchaseBill(payload));
    await refreshProcurementCache();
    if (!payload?.saveAsDraft) notifyShopInventoryChanged({ source: 'procurement_bill' });
    return { synced: true, result };
  }
  if (isOnline()) {
    try {
      const result = await procurementApi.createPurchaseBill(payload);
      await refreshProcurementCache();
      if (!payload?.saveAsDraft) notifyShopInventoryChanged({ source: 'procurement_bill' });
      return { synced: true, result };
    } catch (err: any) {
      if (!isOnline() || isRetryableError(err)) {
        const localId = await addPendingProcurement({ action: 'create_purchase_bill', payload });
        return { synced: false, localId };
      }
      throw err;
    }
  }
  const localId = await addPendingProcurement({ action: 'create_purchase_bill', payload });
  return { synced: false, localId };
}

export async function recordSupplierPaymentOfflineFirst(payload: any): Promise<{
  synced: boolean;
  result?: any;
  localId?: string;
}> {
  // Simple / Network (Option A): the local API or the Main PC records it, or nothing is recorded. Never queued here.
  if (!writeQueueAllowed()) {
    const result = await recordOnServer(() => procurementApi.recordSupplierPayment(payload));
    await refreshProcurementCache();
    return { synced: true, result };
  }
  if (isOnline()) {
    try {
      const result = await procurementApi.recordSupplierPayment(payload);
      await refreshProcurementCache();
      return { synced: true, result };
    } catch (err: any) {
      if (!isOnline() || isRetryableError(err)) {
        const localId = await addPendingProcurement({ action: 'record_supplier_payment', payload });
        return { synced: false, localId };
      }
      throw err;
    }
  }
  const localId = await addPendingProcurement({ action: 'record_supplier_payment', payload });
  return { synced: false, localId };
}

export function processPendingProcurementQueue(): Promise<{ processed: number; succeeded: number; failed: number }> {
  if (!writeQueueAllowed()) return Promise.resolve({ processed: 0, succeeded: 0, failed: 0 }); // offline editions never replay
  return withOutboxLock('procurement', processPendingProcurementQueueLocked);
}

async function processPendingProcurementQueueLocked(): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
}> {
  for (const i of await getInterruptedProcurement()) {
    await setPendingProcurementStatus(i.localId, 'rejected', INTERRUPTED_TEXT);
    notifySyncIssuesChanged();
  }
  const pending = await getAllPendingProcurement();
  let succeeded = 0;
  let failed = 0;
  for (const item of pending) {
    if (!isOnline()) break;
    await setPendingProcurementStatus(item.localId, 'syncing');
    try {
      switch (item.action as PendingProcurementAction) {
        case 'create_purchase_bill':
          await procurementApi.createPurchaseBill(item.payload);
          if (!item.payload?.saveAsDraft) notifyShopInventoryChanged({ source: 'procurement_bill_sync' });
          break;
        case 'record_supplier_payment':
          await procurementApi.recordSupplierPayment(item.payload);
          break;
        default:
          throw new Error(`Unknown action: ${(item as any).action}`);
      }
      await setPendingProcurementStatus(item.localId, 'synced');
      await removePendingProcurement(item.localId);
      succeeded++;
    } catch (err: any) {
      if (isPermanentRejection(err)) {
        await setPendingProcurementStatus(item.localId, 'rejected', rejectionMessage(err));
        notifySyncIssuesChanged();
      } else {
        await setPendingProcurementStatus(item.localId, 'failed', err?.message ?? 'Sync failed');
      }
      failed++;
    }
  }
  if (succeeded > 0) {
    await refreshProcurementCache();
    notifyShopInventoryChanged({ source: 'procurement_queue' });
  }
  return { processed: pending.length, succeeded, failed };
}

export { getProcurementCache, setProcurementCache } from './procurementOfflineCache';
