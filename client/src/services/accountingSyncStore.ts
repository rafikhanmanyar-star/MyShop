/**
 * Offline pending accounting mutations (POS): queue create/update/delete account
 * and post journal entry when offline; sync when back online.
 */

import { openPosOfflineDb } from './posOfflineDb';

const STORE_NAME = 'pending_accounting';

export type PendingAccountingAction =
  | 'create_account'
  | 'update_account'
  | 'delete_account'
  | 'post_journal_entry';

export interface PendingAccountingItem {
  localId: string;
  action: PendingAccountingAction;
  payload: any;
  createdAt: string;
  /** rejected: the server refused it for good (4xx); kept for the user, never retried. */
  status: 'pending' | 'syncing' | 'synced' | 'failed' | 'rejected';
  error?: string;
}

function generateLocalId(): string {
  return `pos-acc-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export async function addPendingAccounting(item: Omit<PendingAccountingItem, 'localId' | 'createdAt' | 'status'>): Promise<string> {
  const db = await openPosOfflineDb();
  const localId = generateLocalId();
  const full: PendingAccountingItem = {
    ...item,
    localId,
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(full, localId);
    tx.oncomplete = () => { db.close(); resolve(localId); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function getAllPendingAccounting(): Promise<PendingAccountingItem[]> {
  const db = await openPosOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      db.close();
      const items = (req.result as PendingAccountingItem[]).filter(
        (i) => i.status === 'pending' || i.status === 'failed'
      );
      resolve(items.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

/** CB-2: items a page left 'syncing' when it closed or reloaded mid-send (read under the outbox lock). */
export async function getInterruptedAccounting(): Promise<PendingAccountingItem[]> {
  const db = await openPosOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => { db.close(); resolve((req.result as PendingAccountingItem[]).filter((i) => i.status === 'syncing')); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

export async function setPendingAccountingStatus(
  localId: string,
  status: PendingAccountingItem['status'],
  error?: string
): Promise<void> {
  const db = await openPosOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(localId);
    getReq.onsuccess = () => {
      const item = getReq.result as PendingAccountingItem | undefined;
      if (!item) { db.close(); resolve(); return; }
      item.status = status;
      if (error != null) item.error = error;
      store.put(item, localId);
      tx.oncomplete = () => { db.close(); resolve(); };
    };
    getReq.onerror = () => { db.close(); reject(getReq.error); };
  });
}

export async function removePendingAccounting(localId: string): Promise<void> {
  const db = await openPosOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(localId);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

/** Items the server refused for good: kept until the user discards them (never silently dropped). */
export async function getRejectedAccounting(): Promise<PendingAccountingItem[]> {
  const db = await openPosOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      db.close();
      resolve((req.result as PendingAccountingItem[]).filter((i) => i.status === 'rejected'));
    };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}
