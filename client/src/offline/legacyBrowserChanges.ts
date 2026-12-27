/**
 * Simple / Network (Option A, 2026-09-28): shop changes an OLDER version of this app left in this browser's storage
 * (the offline queues). They are not in the books. This version never sends them on its own. The owner sees each one,
 * checks it against the books (server), and then — explicitly, one at a time — sends it once, downloads a copy, or
 * removes it from this browser. Sending uses the normal server rules (a sale with its sale number is never booked
 * twice; a closed shift refuses it).
 */
import { apiClient } from '../services/apiClient';
import { idempotentPost } from '../services/idempotency';
import { accountingApi, procurementApi, shopApi } from '../services/shopApi';
import { POS_OFFLINE_DB_NAME } from '../services/posOfflineDb';

export type LegacyKind = 'sale' | 'expense' | 'purchase_bill' | 'supplier_payment' | 'account' | 'journal_entry' | 'category' | 'product' | 'other';
export interface LegacyChange {
  key: string;
  db: string;
  store: string;
  localId: string;
  kind: LegacyKind;
  label: string;
  ref: string | null;
  amount: number | null;
  date: string | null;
  createdAt: string | null;
  status: string | null;
  lastError: string | null;
  action: string | null;
  payload: any;
}
export interface LegacyCheck {
  found: 'yes' | 'possible' | 'no' | 'unknown';
  detail: string;
}

const STORES: [string, string][] = [
  [POS_OFFLINE_DB_NAME, 'sync_queue'],
  [POS_OFFLINE_DB_NAME, 'pending_procurement'],
  [POS_OFFLINE_DB_NAME, 'pending_accounting'],
  [POS_OFFLINE_DB_NAME, 'pending_categories'],
  ['myshop_expense_sync', 'pending'],
  ['myshop_pos_product_sync', 'pending_products'],
];

async function openExisting(name: string): Promise<IDBDatabase | null> {
  const known = (await indexedDB.databases?.().catch(() => null)) ?? null;
  if (known && !known.some((d) => d.name === name)) return null;
  return new Promise((resolve) => {
    const q = indexedDB.open(name);
    q.onupgradeneeded = () => q.transaction?.abort(); // never create or change a store here
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => resolve(null);
  });
}

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : null);
function describe(db: string, store: string, row: any): Omit<LegacyChange, 'key' | 'db' | 'store'> {
  let p: any = row.payload ?? row.payloadJson ?? null;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { /* kept as text */ } }
  const base = { localId: String(row.localId ?? row.id ?? ''), createdAt: row.createdAt ?? null, status: row.syncStatus ?? row.status ?? null,
    lastError: row.lastError ?? row.error ?? null, action: row.action ?? row.entityType ?? null, payload: p };
  if (store === 'sync_queue' && row.entityType === 'sale') {
    return { ...base, kind: 'sale', label: `Sale ${p?.saleNumber ?? ''}`, ref: p?.saleNumber ?? null, amount: n(p?.grandTotal), date: p?.createdAt ?? null };
  }
  if (store === 'pending') return { ...base, kind: 'expense', label: `Expense ${p?.description ?? ''}`.trim(), ref: p?.referenceNumber ?? null, amount: n(p?.amount), date: p?.expenseDate ?? null };
  if (store === 'pending_procurement') {
    if (row.action === 'create_purchase_bill') return { ...base, kind: 'purchase_bill', label: `Purchase bill ${p?.billNumber ?? ''}`, ref: p?.billNumber ?? null, amount: n(p?.totalAmount), date: p?.billDate ?? null };
    return { ...base, kind: 'supplier_payment', label: 'Supplier payment', ref: p?.reference ?? null, amount: n(p?.amount), date: p?.paymentDate ?? null };
  }
  if (store === 'pending_accounting') {
    const kind: LegacyKind = row.action === 'post_journal_entry' ? 'journal_entry' : 'account';
    return { ...base, kind, label: kind === 'journal_entry' ? `Journal entry ${p?.reference ?? ''}` : `Account change (${String(row.action).replace(/_/g, ' ')})`, ref: p?.reference ?? p?.data?.code ?? p?.code ?? null, amount: null, date: p?.date ?? null };
  }
  if (store === 'pending_categories') return { ...base, kind: 'category', label: `Category ${row.name ?? p?.name ?? ''}`, ref: row.name ?? p?.name ?? null, amount: null, date: null };
  if (store === 'pending_products') return { ...base, kind: 'product', label: `Product ${row.payload?.name ?? p?.name ?? ''}`, ref: row.payload?.sku ?? p?.sku ?? row.payload?.name ?? null, amount: null, date: null };
  return { ...base, kind: 'other', label: `${db}/${store}`, ref: null, amount: null, date: null };
}

/** Every change an older version left in this browser (any status). Read-only. */
export async function listLegacyChanges(): Promise<LegacyChange[]> {
  const out: LegacyChange[] = [];
  for (const [dbName, store] of STORES) {
    const db = await openExisting(dbName);
    if (!db) continue;
    if (db.objectStoreNames.contains(store)) {
      const rows: any[] = await new Promise((res) => {
        const r = db.transaction(store, 'readonly').objectStore(store).getAll();
        r.onsuccess = () => res(r.result ?? []);
        r.onerror = () => res([]);
      });
      for (const row of rows) {
        const d = describe(dbName, store, row);
        out.push({ ...d, key: `${dbName}/${store}/${d.localId}`, db: dbName, store });
      }
    }
    db.close();
  }
  return out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

/** Asks the server whether each change is already in the books. */
export async function checkLegacyChanges(items: LegacyChange[]): Promise<Record<string, LegacyCheck>> {
  const r = await apiClient.post<{ results: (LegacyCheck & { key: string })[] }>('/shop/browser-changes/check', {
    items: items.map((i) => ({ key: i.key, kind: i.kind, ref: i.ref, amount: i.amount, date: i.date })),
  });
  return Object.fromEntries((r?.results ?? []).map((x) => [x.key, { found: x.found, detail: x.detail }]));
}

async function removeRow(item: LegacyChange): Promise<void> {
  const db = await openExisting(item.db);
  if (!db) return;
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(item.store, 'readwrite');
    tx.objectStore(item.store).delete(item.localId);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
  db.close();
}

/** Sends one change once, through the normal API (server rules apply). Removed from this browser only on success. */
export async function sendLegacyChange(item: LegacyChange): Promise<unknown> {
  const p = item.payload;
  let result: unknown;
  switch (item.kind) {
    case 'sale': result = await shopApi.createSale(p); break;
    case 'expense': result = await idempotentPost('expense.create', '/shop/expenses', p); break;
    case 'purchase_bill': result = await procurementApi.createPurchaseBill(p); break;
    case 'supplier_payment': result = await procurementApi.recordSupplierPayment(p); break;
    case 'category': result = await shopApi.createShopCategory({ name: item.ref ?? p?.name, ...(p?.parentId ? { parentId: p.parentId } : {}) }); break;
    case 'journal_entry': result = await accountingApi.postJournalEntry(p); break;
    case 'account':
      if (item.action === 'create_account') result = await accountingApi.createAccount(p);
      else if (item.action === 'update_account') result = await accountingApi.updateAccount(p?.id, p?.data);
      else if (item.action === 'delete_account') result = await accountingApi.deleteAccount(p?.id);
      else throw new Error('Unknown account change');
      break;
    case 'product': { const { localImageId: _img, ...rest } = p ?? {}; result = await shopApi.createProduct(rest); break; }
    default: throw new Error('This change cannot be sent; download a copy and enter it again.');
  }
  await removeRow(item);
  return result;
}

/** Removes one change from this browser (after the owner confirmed and, ideally, downloaded a copy). */
export async function removeLegacyChange(item: LegacyChange): Promise<void> {
  await removeRow(item);
}

/** A .json copy of the listed changes, saved by the browser (Downloads). */
export function downloadLegacyChanges(items: LegacyChange[]): void {
  const blob = new Blob([JSON.stringify({ origin: location.origin, at: new Date().toISOString(), items }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `myshop-browser-changes-${location.host.replace(/[^a-z0-9]+/gi, '-')}-${Date.now()}.json`;
  a.click();
}
