/**
 * Option A (owner decision 2026-09-28). Simple and Network never keep shop changes in the browser: a save goes to the
 * local API (or the Main PC) even when the browser reports "offline" (no internet), counts only when the server
 * confirms it, and a failure says "Not recorded" and queues nothing. Automatic replay and the pull-sync mirror are off.
 * Cloud keeps its established queue.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ edition: 'simple' as 'simple' | 'network' | 'cloud' }));
vi.mock('../config/edition', async (orig) => {
  const real = await orig<any>();
  const { editionHasFeature } = await import('../shared/editionFeatures');
  return { ...real, get EDITION() { return ed.edition; }, get IS_STANDALONE() { return ed.edition !== 'cloud'; }, hasFeature: (f: any) => editionHasFeature(ed.edition, f), isOffline: () => ed.edition !== 'cloud' };
});
const api = vi.hoisted(() => ({ post: vi.fn(), createPurchaseBill: vi.fn(), recordSupplierPayment: vi.fn(), createShopCategory: vi.fn(), getShopCategories: vi.fn(), createAccount: vi.fn() }));
vi.mock('../services/apiClient', () => ({ apiClient: { post: api.post, get: vi.fn() } }));
vi.mock('../services/shopApi', () => ({
  procurementApi: { createPurchaseBill: api.createPurchaseBill, recordSupplierPayment: api.recordSupplierPayment, getPurchaseBills: vi.fn(async () => []), getSuppliers: vi.fn(async () => []) },
  shopApi: { createShopCategory: api.createShopCategory, getShopCategories: api.getShopCategories, getVendors: vi.fn(async () => []) },
  accountingApi: { createAccount: api.createAccount, getAccounts: vi.fn(async () => []), getJournalEntries: vi.fn(async () => []) },
}));
const queued = vi.hoisted(() => ({ expense: vi.fn(async () => 'local-e'), procurement: vi.fn(async () => 'local-p'), category: vi.fn(async () => 'local-c'), accounting: vi.fn(async () => 'local-a') }));
vi.mock('../services/expenseSyncStore', () => ({ addPending: queued.expense, getAllPending: vi.fn(async () => []), setStatus: vi.fn(), removePending: vi.fn(), getInterruptedExpenses: vi.fn(async () => []) }));
vi.mock('../services/procurementSyncStore', () => ({ addPendingProcurement: queued.procurement, getAllPendingProcurement: vi.fn(async () => []), setPendingProcurementStatus: vi.fn(), removePendingProcurement: vi.fn(), getInterruptedProcurement: vi.fn(async () => []) }));
vi.mock('../services/categorySyncStore', () => ({ addPendingCategory: queued.category, getAllPendingCategories: vi.fn(async () => []), setPendingCategoryStatus: vi.fn(), removePendingCategory: vi.fn(), getInterruptedCategories: vi.fn(async () => []) }));
vi.mock('../services/accountingSyncStore', () => ({ addPendingAccounting: queued.accounting, getAllPendingAccounting: vi.fn(async () => []), setPendingAccountingStatus: vi.fn(), removePendingAccounting: vi.fn(), getInterruptedAccounting: vi.fn(async () => []) }));
vi.mock('../services/procurementOfflineCache', () => ({ setProcurementCache: vi.fn(), getProcurementCache: vi.fn(async () => null), getTenantId: () => 't1' }));
vi.mock('../services/categoriesOfflineCache', () => ({ setCategories: vi.fn(), getCachedCategories: vi.fn(async () => []) }));
vi.mock('../services/accountingOfflineCache', () => ({ setAccountingCache: vi.fn(), getAccountingCache: vi.fn(async () => null) }));
vi.mock('../services/posOfflineDb', () => ({ getTenantId: () => 't1', POS_OFFLINE_DB_NAME: 'myshop_pos_offline' }));
vi.mock('./outboxLock', () => ({ INTERRUPTED_TEXT: 'x', withOutboxLock: (_n: string, fn: () => Promise<unknown>) => fn() }));

import { createExpenseOfflineFirst, processQueue } from '../services/expenseSyncService';
import { createPurchaseBillOfflineFirst, recordSupplierPaymentOfflineFirst, processPendingProcurementQueue } from '../services/procurementSyncService';
import { createCategoryOfflineFirst } from '../services/categorySyncService';
import { createAccountOfflineFirst } from '../services/accountingSyncService';
import { saleQueueAllowed, syncMirrorAllowed, writeQueueAllowed } from './browserQueue';

const setOnline = (v: boolean) => Object.defineProperty(navigator, 'onLine', { value: v, configurable: true });
const down = { error: 'unavailable', status: 503, connectivity: true };

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  Object.values(queued).forEach((f) => f.mockClear());
  api.getShopCategories.mockResolvedValue([]);
});

describe.each(['simple', 'network'] as const)('%s: the browser never keeps shop changes', (edition) => {
  beforeEach(() => { ed.edition = edition; });

  it('queues are off; the pull-sync mirror is off', () => {
    expect([saleQueueAllowed(), writeQueueAllowed(), syncMirrorAllowed()]).toEqual([false, false, false]);
  });

  it('no internet (browser offline) but the local API is up: every save goes to the server and is confirmed', async () => {
    setOnline(false);
    api.post.mockResolvedValue({ id: 'exp-1' });
    api.createPurchaseBill.mockResolvedValue({ id: 'bill-1' });
    api.recordSupplierPayment.mockResolvedValue({ id: 'pay-1' });
    api.createShopCategory.mockResolvedValue({ id: 'cat-1' });
    api.createAccount.mockResolvedValue({ id: 'acc-1' });
    expect(await createExpenseOfflineFirst({ amount: 55 } as any)).toEqual({ synced: true, serverId: 'exp-1' });
    expect(await createPurchaseBillOfflineFirst({ billNumber: 'B1' })).toMatchObject({ synced: true, result: { id: 'bill-1' } });
    expect(await recordSupplierPaymentOfflineFirst({ amount: 10 })).toMatchObject({ synced: true });
    expect(await createCategoryOfflineFirst('Tea')).toMatchObject({ synced: true, id: 'cat-1' });
    expect(await createAccountOfflineFirst({ name: 'X' })).toMatchObject({ synced: true });
    expect(api.post).toHaveBeenCalledWith('/shop/expenses', { amount: 55 }, { headers: { 'Idempotency-Key': expect.stringMatching(/^expense.create:/) } });
    for (const q of Object.values(queued)) expect(q).not.toHaveBeenCalled();
  });

  it('server unreachable: "Not recorded", nothing queued, nothing promised', async () => {
    setOnline(true);
    api.post.mockRejectedValue(down);
    api.createPurchaseBill.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(createExpenseOfflineFirst({ amount: 55 } as any)).rejects.toMatchObject({ notRecorded: true, connectivity: true });
    const err = await createPurchaseBillOfflineFirst({ billNumber: 'B1' }).catch((e) => e);
    expect(err.message).toMatch(edition === 'network' ? /^Not recorded: the Main PC could not be reached/ : /^Not recorded: the MyShop service on this PC could not be reached/);
    expect(err.message).not.toMatch(/sync|later|offline/i);
    for (const q of Object.values(queued)) expect(q).not.toHaveBeenCalled();
  });

  it('answer lost (504): "Not confirmed" — never claims nothing was saved; still nothing queued', async () => {
    api.post.mockRejectedValue({ error: 'Gateway timeout', status: 504, connectivity: true });
    const err = await createExpenseOfflineFirst({ amount: 55 } as any).catch((e) => e);
    expect(err).toMatchObject({ unconfirmed: true, connectivity: true });
    expect(err.message).toMatch(/^Not confirmed: .* may or may not have been recorded\. Saving it again is safe: it will not be recorded twice.$/);
    expect(queued.expense).not.toHaveBeenCalled();
  });

  it('a repeat of the same save after "Not confirmed" reuses its key; a confirmed save starts a new key', async () => {
    localStorage.clear();
    api.post.mockRejectedValueOnce({ error: 'Gateway timeout', status: 504, connectivity: true }).mockResolvedValueOnce({ id: 'exp-9' }).mockResolvedValueOnce({ id: 'exp-10' });
    await createExpenseOfflineFirst({ amount: 12, description: 'tea' } as any).catch(() => null);
    await createExpenseOfflineFirst({ amount: 12, description: 'tea' } as any);
    await createExpenseOfflineFirst({ amount: 12, description: 'tea' } as any); // a second, deliberate identical expense
    const keys = api.post.mock.calls.map((c: any[]) => c[2]?.headers?.['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('a server refusal is shown as not recorded with its reason', async () => {
    api.post.mockRejectedValue({ error: 'Amount must be positive', status: 400 });
    await expect(createExpenseOfflineFirst({ amount: -1 } as any)).rejects.toMatchObject({ message: 'Not recorded: Amount must be positive', connectivity: false });
    expect(queued.expense).not.toHaveBeenCalled();
  });

  it('queue processors never replay', async () => {
    expect(await processQueue()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(await processPendingProcurementQueue()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('cloud keeps its established offline queue', () => {
  beforeEach(() => { ed.edition = 'cloud'; });
  it('browser offline: the expense and the bill are queued (as before)', async () => {
    setOnline(false);
    expect(await createExpenseOfflineFirst({ amount: 55 } as any)).toEqual({ synced: false, localId: 'local-e' });
    expect(await createPurchaseBillOfflineFirst({ billNumber: 'B1' })).toEqual({ synced: false, localId: 'local-p' });
    expect(api.post).not.toHaveBeenCalled();
    expect([saleQueueAllowed(), writeQueueAllowed(), syncMirrorAllowed()]).toEqual([true, true, true]);
  });
});
