import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WP-17 owner correction 3: a queued change the server refuses for good (e.g. 409 USE_CORRECTIONS, 400 for a
 * negative amount) stays visible as "not saved" with a route, is never retried, and is never silently lost.
 * The IndexedDB stores are replaced by an in-memory copy with the same filtering rules.
 */
const mem = vi.hoisted(() => ({ items: new Map<string, any>() }));
const api = vi.hoisted(() => ({ createPurchaseBill: vi.fn(), recordSupplierPayment: vi.fn() }));

vi.mock('../services/procurementSyncStore', () => ({
  addPendingProcurement: vi.fn(),
  getAllPendingProcurement: async () => [...mem.items.values()].filter((i) => i.status === 'pending' || i.status === 'failed'),
  getRejectedProcurement: async () => [...mem.items.values()].filter((i) => i.status === 'rejected'),
  getInterruptedProcurement: async () => [...mem.items.values()].filter((i) => i.status === 'syncing'),
  setPendingProcurementStatus: async (id: string, status: string, error?: string) => {
    const i = mem.items.get(id);
    if (i) Object.assign(i, { status, ...(error != null ? { error } : {}) });
  },
  removePendingProcurement: async (id: string) => void mem.items.delete(id),
}));
vi.mock('../services/expenseSyncStore', () => ({ getRejectedExpenses: async () => [], removePending: vi.fn() }));
vi.mock('../services/accountingSyncStore', () => ({ getRejectedAccounting: async () => [], removePendingAccounting: vi.fn() }));
vi.mock('../services/shopApi', () => ({
  procurementApi: { ...api, getPurchaseBills: async () => [], getSupplierPayments: async () => [], reports: { apAging: async () => null, inventoryValuation: async () => null } },
}));
vi.mock('../services/procurementOfflineCache', () => ({ setProcurementCache: vi.fn(), getProcurementCache: vi.fn(), getTenantId: () => null }));
vi.mock('../utils/shopInventoryEvents', () => ({ notifyShopInventoryChanged: vi.fn() }));

import { isPermanentRejection, listSyncIssues, discardSyncIssue, SYNC_ISSUES_EVENT } from './syncIssues';
import { processPendingProcurementQueue } from '../services/procurementSyncService';

const queue = (localId: string, payload: any) =>
  mem.items.set(localId, { localId, action: 'record_supplier_payment', payload, createdAt: `2026-09-25T10:00:0${mem.items.size}Z`, status: 'pending' });

beforeEach(() => {
  mem.items.clear();
  api.recordSupplierPayment.mockReset();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

describe('which errors are permanent', () => {
  it.each([
    [400, true], [403, true], [404, true], [409, true], [422, true],
    [401, false], [408, false], [429, false], [500, false], [502, false], [503, false], [0, false], [undefined, false],
  ])('status %s → permanent %s', (status, expected) => {
    expect(isPermanentRejection({ status })).toBe(expected);
  });
});

describe('a refused queued change', () => {
  it('is kept as "not saved" with the server message and a route, and is not retried', async () => {
    queue('p1', { amount: -50 });
    queue('p2', { amount: 100 });
    api.recordSupplierPayment
      .mockRejectedValueOnce({ status: 400, message: 'Payment amount must be greater than 0' })
      .mockRejectedValueOnce({ status: 503, message: 'Service unavailable' });
    const heard = vi.fn();
    window.addEventListener(SYNC_ISSUES_EVENT, heard);
    const first = await processPendingProcurementQueue();
    expect(first).toMatchObject({ processed: 2, failed: 2 });
    expect(mem.items.get('p1').status).toBe('rejected');
    expect(mem.items.get('p2').status).toBe('failed');
    expect(heard).toHaveBeenCalled();

    // Next round: only the temporary failure is retried; the refused one is left alone.
    api.recordSupplierPayment.mockResolvedValueOnce({ id: 'srv' });
    const second = await processPendingProcurementQueue();
    expect(second.processed).toBe(1);
    expect(api.recordSupplierPayment).toHaveBeenCalledTimes(3);
    expect(mem.items.has('p2')).toBe(false);
    expect(mem.items.get('p1').status).toBe('rejected');

    const issues = await listSyncIssues();
    expect(issues).toEqual([
      expect.objectContaining({ source: 'procurement', localId: 'p1', message: 'Payment amount must be greater than 0', route: '/procurement', routeLabel: 'Open Purchases' }),
    ]);
    // Only the user removes it.
    await discardSyncIssue(issues[0]);
    expect(await listSyncIssues()).toEqual([]);
  });

  it('a posted-record refusal (409 USE_CORRECTIONS) keeps its message pointing to Correct…', async () => {
    queue('p3', { amount: 10 });
    api.recordSupplierPayment.mockRejectedValueOnce({
      status: 409,
      code: 'USE_CORRECTIONS',
      message: 'CHQ-1 is posted, so it can no longer be edited or deleted here. Open Purchases, find the payment and choose Correct…',
    });
    await processPendingProcurementQueue();
    const [issue] = await listSyncIssues();
    expect(issue.message).toMatch(/choose Correct…/);
  });
});
