/**
 * 1.2.12 physical UAT defect: a Full Replace Restore gives the shop new branch ids, the desktop app still holds the OLD one in its profile and
 * sends it as `x-branch-id` on every request; the server (correctly) answers 403 INVALID_BRANCH to all of them and the screens stay empty.
 *
 * This file simulates the exact case with the real apiClient and a fake server that enforces what tenantMiddleware enforces. The 1.2.12 client
 * fails the first two tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Req = { url: string; branch: string | null };
let calls: Req[] = [];
let shopBranches: string[] = [];
let alwaysInvalid = false;

/** The server side of the rule (middleware/tenantMiddleware.ts): a branch header must name a branch of the shop, otherwise 403 INVALID_BRANCH. */
function installServer() {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const branch = ((init.headers ?? {}) as Record<string, string>)['x-branch-id'] ?? null;
    calls.push({ url: String(url), branch });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (alwaysInvalid || (branch && !shopBranches.includes(branch))) return json(403, { error: 'Branch not found or access denied', code: 'INVALID_BRANCH' });
    if (String(url).endsWith('/forbidden')) return json(403, { error: 'You may not do this', code: 'FORBIDDEN' });
    return json(200, [{ id: 'p1' }, { id: 'p2' }]);
  }));
}

const freshClient = async () => {
  vi.resetModules();
  return (await import('./apiClient')).apiClient;
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('auth_token', 'x.e30.y');
  localStorage.setItem('tenant_id', 'tenant_local');
  alwaysInvalid = false;
});
afterEach(() => vi.unstubAllGlobals());

describe('the desktop app holds the branch of the shop that was replaced', () => {
  it('EXACT PHYSICAL CASE: stored branch A, restored shop has branch B -> the request still succeeds (stale id dropped, request retried without it)', async () => {
    shopBranches = ['branch-B'];
    localStorage.setItem('app_branch_id', 'branch-A');
    localStorage.setItem('app_org_id', 'tenant_local');
    installServer();
    const api = await freshClient();
    const rows = await api.get<{ id: string }[]>('/shop/products');
    expect(rows).toHaveLength(2); // the restored products appear, not an error
    expect(calls.map((c) => c.branch)).toEqual(['branch-A', null]); // the bad header was sent once, then dropped
    expect(localStorage.getItem('app_branch_id')).toBeNull(); // the stale id is gone from the profile
    expect(api.getBranchId()).toBeNull();
    await api.get('/shop/branches'); // later requests never send it again
    expect(calls[calls.length - 1].branch).toBeNull();
  });

  it('INVALID_BRANCH is retried exactly once, never indefinitely; with no stored branch it is not retried at all', async () => {
    alwaysInvalid = true;
    shopBranches = [];
    localStorage.setItem('app_branch_id', 'branch-A');
    installServer();
    let api = await freshClient();
    await expect(api.get('/shop/products')).rejects.toMatchObject({ status: 403, code: 'INVALID_BRANCH' });
    expect(calls).toHaveLength(2); // original + ONE retry
    localStorage.removeItem('app_branch_id');
    installServer();
    api = await freshClient();
    await expect(api.get('/shop/products')).rejects.toMatchObject({ code: 'INVALID_BRANCH' });
    expect(calls).toHaveLength(1);
  });

  it('a branch that is still valid is left untouched, and sent', async () => {
    shopBranches = ['branch-A'];
    localStorage.setItem('app_branch_id', 'branch-A');
    installServer();
    const api = await freshClient();
    await api.get('/shop/products');
    expect(calls.map((c) => c.branch)).toEqual(['branch-A']);
    expect(localStorage.getItem('app_branch_id')).toBe('branch-A');
  });

  it('a real 403 that is not INVALID_BRANCH is neither retried nor allowed to clear the branch', async () => {
    shopBranches = ['branch-A'];
    localStorage.setItem('app_branch_id', 'branch-A');
    installServer();
    const api = await freshClient();
    await expect(api.get('/shop/forbidden')).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(calls).toHaveLength(1);
    expect(localStorage.getItem('app_branch_id')).toBe('branch-A');
  });
});
