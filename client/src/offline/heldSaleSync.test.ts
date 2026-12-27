import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A sale queued offline whose shift closed before it synced: the server holds it for the owner (409
 * SALE_HELD_FOR_REVIEW). The queue keeps it as HELD (not discarded, not discardable), lists it under "Changes not
 * saved", sends it once per sync run (it used to be sent 64 times in a row), removes it when the owner has posted it
 * (the server answers with the posted sale), and stops sending it once declined. The IndexedDB queue is replaced by an
 * in-memory copy with the same filtering rules.
 */
const mem = vi.hoisted(() => ({ jobs: new Map<string, any>() }));
const api = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('./localDb', () => ({
  applyBootstrapPayload: vi.fn(), applySyncChangesPayload: vi.fn(), ensureOfflineMirrorForTenant: vi.fn(), getAllLocalSkus: async () => [], getSyncMeta: async () => null,
  resetAbandonedSyncingJobs: async () => undefined,
  getPendingSyncJobs: async () => [...mem.jobs.values()].filter((j) => ['PENDING', 'FAILED', 'HELD'].includes(j.syncStatus)),
  getHeldOrDeclinedSyncJobs: async () => [...mem.jobs.values()].filter((j) => ['HELD', 'DECLINED', 'BLOCKED'].includes(j.syncStatus)),
  updateSyncJob: async (id: string, patch: any) => void Object.assign(mem.jobs.get(id), patch),
  removeSyncJob: async (id: string) => void mem.jobs.delete(id),
}));
vi.mock('../services/apiClient', () => ({ apiClient: { post: api.post, get: vi.fn(), getTenantId: () => 'fixture' } }));
vi.mock('../services/shopApi', () => ({ shopApi: {} }));
vi.mock('./outboxLock', () => ({ withOutboxLock: (_n: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('../services/procurementSyncStore', () => ({ getRejectedProcurement: async () => [], removePendingProcurement: vi.fn() }));
vi.mock('../services/expenseSyncStore', () => ({ getRejectedExpenses: async () => [], removePending: vi.fn() }));
vi.mock('../services/accountingSyncStore', () => ({ getRejectedAccounting: async () => [], removePendingAccounting: vi.fn() }));

import { processUnifiedOutbox } from './syncEngine';
import { listSyncIssues } from './syncIssues';

const SALE = { saleNumber: 'SALE-OFF-sn-1-abc', grandTotal: 120, shiftId: 'closed-shift', createdAt: '2026-09-27T13:18:26.922Z' };
const held = Object.assign(new Error("Held for the owner's review, not posted: That shift is closed."), { status: 409, code: 'SALE_HELD_FOR_REVIEW' });
const declined = Object.assign(new Error('The owner declined this offline sale; it was not posted.'), { status: 409, code: 'SALE_DECLINED' });

beforeEach(() => {
  mem.jobs.clear();
  api.post.mockReset();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  mem.jobs.set('saleq-1', { tenantId: 'fixture', localId: 'saleq-1', entityType: 'sale', operation: 'CREATE', payloadJson: JSON.stringify(SALE), createdAt: '2026-09-27T13:18:27.768Z', syncStatus: 'PENDING', retryCount: 0 });
});

describe('offline sale whose shift closed before it synced', () => {
  it('keeps closed drawer evidence without retrying or offering disposal',async()=>{
    api.post.mockRejectedValueOnce(Object.assign(new Error('Closed'),{code:'DRAWER_CLOSED'}))
    await processUnifiedOutbox()
    await processUnifiedOutbox()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(mem.jobs.get('saleq-1')).toMatchObject({syncStatus:'BLOCKED',payloadJson:JSON.stringify(SALE)})
    expect(await listSyncIssues()).toMatchObject([{source:'sale',canDiscard:false}])
  })
  it.each([false,true])('preserves mixed tender through a held approval and duplicate response, reverse=%s',async reverse=>{
    const payments=[{method:'Cash',amount:300},{method:'Card',amount:200,bankAccountId:'linked'}]
    const sale={...SALE,grandTotal:430,totalPaid:500,changeDue:70,paymentMethod:'Multiple',paymentDetails:reverse?payments.reverse():payments}
    const job=mem.jobs.get('saleq-1')
    job.payloadJson=JSON.stringify(sale)
    api.post.mockRejectedValueOnce(held).mockResolvedValueOnce({id:'posted',duplicate:true})
    await processUnifiedOutbox()
    expect(job.syncStatus).toBe('HELD')
    expect(JSON.parse(job.payloadJson)).toEqual(sale)
    await processUnifiedOutbox()
    await processUnifiedOutbox()
    expect(api.post.mock.calls).toEqual([['/shop/sales',sale],['/shop/sales',sale]])
    expect(mem.jobs.size).toBe(0)
  })
  it('is kept as HELD, listed (not discardable), and sent once per run — not 64 times', async () => {
    api.post.mockRejectedValue(held);
    await processUnifiedOutbox();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mem.jobs.get('saleq-1')).toMatchObject({ syncStatus: 'HELD', retryCount: 1 });
    const [issue] = await listSyncIssues();
    expect(issue).toMatchObject({ source: 'sale', canDiscard: false, route: '/approvals', createdAt: SALE.createdAt });
    expect(issue.label).toMatch(/Offline sale waiting for the owner: SALE-OFF-sn-1-abc Rs 120/);
    await processUnifiedOutbox();
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenLastCalledWith('/shop/sales', SALE); // the original queued sale, unchanged
  });

  it('is removed once the owner posted it (the server answers with the posted sale), never posted twice by the till', async () => {
    api.post.mockRejectedValueOnce(held).mockResolvedValueOnce({ id: 'posted-sale', duplicate: true });
    await processUnifiedOutbox();
    await processUnifiedOutbox();
    expect(mem.jobs.has('saleq-1')).toBe(false);
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('stops being sent once the owner declined it; it can then be dismissed', async () => {
    api.post.mockRejectedValue(declined);
    await processUnifiedOutbox();
    expect(mem.jobs.get('saleq-1')).toMatchObject({ syncStatus: 'DECLINED' });
    await processUnifiedOutbox();
    expect(api.post).toHaveBeenCalledTimes(1);
    const [issue] = await listSyncIssues();
    expect(issue).toMatchObject({ source: 'sale', canDiscard: true });
  });

  it('any other failure is also sent once per run (no retry storm)', async () => {
    api.post.mockRejectedValue(Object.assign(new Error('Service unreachable'), { status: 503 }));
    await processUnifiedOutbox();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mem.jobs.get('saleq-1')).toMatchObject({ syncStatus: 'FAILED' });
  });
});
