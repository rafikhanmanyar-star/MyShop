import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CB-2 (owner decision on offline queues): queued creates are sent once or stay visibly unresolved.
 * The expense store is replaced by an in-memory copy with the same status rules as expenseSyncStore; the API is
 * slow, so overlapping runs really overlap. Without the lock, three overlapping runs send the same expense three
 * times; with it, once.
 */
const mem = vi.hoisted(() => ({ items: new Map<string, any>() }));
const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../services/expenseSyncStore', () => ({
  addPending: vi.fn(),
  getAllPending: async () => [...mem.items.values()].filter((i) => i.status === 'pending' || i.status === 'failed'),
  getInterruptedExpenses: async () => [...mem.items.values()].filter((i) => i.status === 'syncing'),
  getRejectedExpenses: async () => [...mem.items.values()].filter((i) => i.status === 'rejected'),
  setStatus: async (id: string, status: string, _serverId?: string, error?: string) => {
    const i = mem.items.get(id);
    if (i) Object.assign(i, { status, ...(error != null ? { error } : {}) });
  },
  removePending: async (id: string) => void mem.items.delete(id),
}));
vi.mock('../services/apiClient', () => ({ apiClient: api }));
vi.mock('../services/procurementSyncStore', () => ({ getRejectedProcurement: async () => [], removePendingProcurement: vi.fn() }));
vi.mock('../services/accountingSyncStore', () => ({ getRejectedAccounting: async () => [], removePendingAccounting: vi.fn() }));

import { processQueue } from '../services/expenseSyncService';
import { INTERRUPTED_TEXT, withOutboxLock } from './outboxLock';
import { listSyncIssues } from './syncIssues';

const queue = (localId: string, status = 'pending') =>
  mem.items.set(localId, { localId, payload: { expenseDate: '2026-09-27', amount: 100 + mem.items.size }, createdAt: `2026-09-27T10:00:0${mem.items.size}Z`, status });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  mem.items.clear();
  api.post.mockReset();
  api.post.mockImplementation(async () => { await sleep(20); return { id: `srv-${api.post.mock.calls.length}` }; });
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

describe('offline outbox lock', () => {
  it('overlapping runs (two tabs, or two triggers in one tab) send each queued expense once', async () => {
    queue('e1');
    queue('e2');
    const runs = await Promise.all([processQueue(), processQueue(), processQueue()]);
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls.map((c) => c[1].amount).sort()).toEqual([100, 101]);
    expect(runs.map((r) => r.succeeded)).toEqual([2, 0, 0]);
    expect(mem.items.size).toBe(0);
  });

  it('a refused item (401 from an out-of-date screen, or offline) stays queued and is sent once on the retry', async () => {
    queue('e1');
    api.post.mockRejectedValueOnce({ status: 401, error: 'MyShop was updated…', code: 'CLIENT_UPDATE_REQUIRED' });
    expect((await processQueue()).failed).toBe(1);
    expect(mem.items.get('e1').status).toBe('failed');
    expect(await listSyncIssues()).toEqual([]); // retryable: not a "not saved" item
    expect((await processQueue()).succeeded).toBe(1);
    expect(api.post).toHaveBeenCalledTimes(2); // the refusal, then the one successful send
    expect(mem.items.size).toBe(0);
    await processQueue();
    expect(api.post).toHaveBeenCalledTimes(2); // nothing is sent again
  });

  it('an item left "syncing" by a page that closed mid-send is not sent again: it is listed under "Changes not saved"', async () => {
    queue('e1', 'syncing');
    queue('e2');
    await processQueue();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][1].amount).toBe(101);
    expect(mem.items.get('e1')).toMatchObject({ status: 'rejected', error: INTERRUPTED_TEXT });
    const issues = await listSyncIssues();
    expect(issues.map((i) => [i.localId, i.message, i.route])).toEqual([['e1', INTERRUPTED_TEXT, '/expenses']]);
    await processQueue();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('without Web Locks the runs are still serialised within the tab; different queues do not wait for each other', async () => {
    expect((navigator as any).locks).toBeUndefined(); // jsdom: the in-tab fallback
    const order: string[] = [];
    const job = (name: string, ms: number) => async () => { order.push(`${name}+`); await sleep(ms); order.push(`${name}-`); };
    await Promise.all([withOutboxLock('a', job('a1', 30)), withOutboxLock('a', job('a2', 1)), withOutboxLock('b', job('b1', 1))]);
    expect(order.indexOf('a1-')).toBeLessThan(order.indexOf('a2+'));
    expect(order.indexOf('b1-')).toBeLessThan(order.indexOf('a1-'));
  });
});
