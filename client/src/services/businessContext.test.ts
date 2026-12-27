/**
 * After the shop's data is replaced the app must not keep pointing at records that are gone: startup validation, restore invalidation, both restore
 * directions, a reinstall that keeps the profile, and ids (never names) deciding what is valid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cleared: string[] = [];
const mirror = vi.hoisted(() => ({ cleared: 0 }));
vi.mock('../offline/localDb', () => ({ clearOfflineMirrorStores: async () => { mirror.cleared += 1; } }));
vi.mock('./posOfflineDb', () => ({
  openPosOfflineDb: async () => ({
    objectStoreNames: { contains: () => true },
    transaction: (name: string) => {
      const t: any = { objectStore: () => ({ clear: () => { cleared.push(name); } }) };
      queueMicrotask(() => t.oncomplete?.());
      return t;
    },
    close: () => undefined,
  }),
}));

type Shop = { branches: { id: string; name: string }[]; terminals: { id: string }[]; epoch: string | null; down?: boolean };
let shop: Shop;
let seen: { url: string; branch: string | null }[] = [];

function server() {
  seen = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (shop.down) throw new TypeError('Failed to fetch');
    const branch = ((init?.headers ?? {}) as Record<string, string>)['x-branch-id'] ?? null;
    seen.push({ url: String(url), branch });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/health')) return json(200, { status: 'healthy', ...(shop.epoch ? { dataEpoch: shop.epoch } : {}) });
    if (branch && !shop.branches.some((b) => b.id === branch)) return json(403, { error: 'Branch not found or access denied', code: 'INVALID_BRANCH' });
    if (String(url).endsWith('/shop/branches')) return json(200, shop.branches);
    if (String(url).endsWith('/shop/terminals')) return json(200, shop.terminals);
    return json(200, []);
  }));
}

const load = async () => {
  vi.resetModules();
  const ctx = await import('./businessContext');
  const api = (await import('./apiClient')).apiClient;
  return { ...ctx, api };
};

beforeEach(() => {
  localStorage.clear();
  cleared.length = 0;
  mirror.cleared = 0;
  localStorage.setItem('auth_token', 'x.e30.y');
  localStorage.setItem('tenant_id', 'tenant_local');
  localStorage.setItem('theme', 'dark');
  shop = { branches: [{ id: 'branch-B', name: 'Main Store' }], terminals: [{ id: 'term-1' }], epoch: 'E1' };
  server();
});
afterEach(() => vi.unstubAllGlobals());

describe('startup validation of what this computer saved', () => {
  it('a saved branch that is not in the shop is removed (and the question is asked without it)', async () => {
    localStorage.setItem('app_branch_id', 'branch-A');
    localStorage.setItem(`myshop.dataEpoch`, 'E1');
    const { reconcileBusinessContext, api } = await load();
    const events: string[] = [];
    window.addEventListener('myshop:branch-invalid', (e) => events.push((e as CustomEvent).detail.stale));
    const r = await reconcileBusinessContext();
    expect(r).toMatchObject({ branchCleared: true, epochChanged: false });
    expect(localStorage.getItem('app_branch_id')).toBeNull();
    expect(api.getBranchId()).toBeNull();
    expect(events).toEqual(['branch-A']);
    const asked = seen.find((s) => s.url.endsWith('/shop/branches'))!;
    expect(asked.branch).toBeNull(); // the stale id never travelled with the question that checks it
  });

  it('a saved branch that is still valid is left exactly as it is', async () => {
    localStorage.setItem('app_branch_id', 'branch-B');
    localStorage.setItem('myshop.dataEpoch', 'E1');
    const { reconcileBusinessContext, api } = await load();
    expect(await reconcileBusinessContext()).toMatchObject({ branchCleared: false, terminalCleared: false });
    expect(localStorage.getItem('app_branch_id')).toBe('branch-B');
    expect(api.getBranchId()).toBe('branch-B');
  });

  it('IDs decide, not names: a restored branch with the SAME NAME as the old one does not make the old id valid, and is not picked by name', async () => {
    shop.branches = [{ id: 'branch-B', name: 'Main Store' }];
    localStorage.setItem('app_branch_id', 'branch-A'); // the old branch was also called "Main Store"
    localStorage.setItem('myshop.dataEpoch', 'E1');
    const { reconcileBusinessContext, api } = await load();
    expect((await reconcileBusinessContext()).branchCleared).toBe(true);
    expect(localStorage.getItem('app_branch_id')).toBeNull(); // not silently re-pointed to B because of the name
    expect(api.getBranchId()).toBeNull();
  });

  it('a saved terminal that no longer exists is removed; one that exists stays', async () => {
    localStorage.setItem('myshop.dataEpoch', 'E1');
    localStorage.setItem('pos_assigned_terminal_id', 'term-gone');
    const { reconcileBusinessContext } = await load();
    expect((await reconcileBusinessContext()).terminalCleared).toBe(true);
    expect(localStorage.getItem('pos_assigned_terminal_id')).toBeNull();
    localStorage.setItem('pos_assigned_terminal_id', 'term-1');
    expect((await (await load()).reconcileBusinessContext()).terminalCleared).toBe(false);
    expect(localStorage.getItem('pos_assigned_terminal_id')).toBe('term-1');
  });

  it('a different data epoch drops the offline copies (not the unsent work) and remembers the new epoch; the same epoch changes nothing', async () => {
    localStorage.setItem('myshop.dataEpoch', 'E0');
    const { reconcileBusinessContext } = await load();
    expect((await reconcileBusinessContext()).epochChanged).toBe(true);
    expect(mirror.cleared).toBe(1);
    expect(cleared.sort()).toEqual(['accounting', 'branches', 'categories', 'dashboard', 'procurement', 'terminals']);
    expect(cleared.some((n) => /pending|queue/.test(n))).toBe(false); // unsent offline sales, purchases and categories are never wiped
    expect(localStorage.getItem('myshop.dataEpoch')).toBe('E1');
    mirror.cleared = 0; cleared.length = 0;
    expect((await (await load()).reconcileBusinessContext()).epochChanged).toBe(false);
    expect(mirror.cleared).toBe(0);
  });

  it('a profile that has never seen an epoch (an app from before this fix, or a reinstall with the profile kept) is reset once', async () => {
    localStorage.setItem('app_branch_id', 'branch-A'); // the exact 1.2.12 physical state
    const { reconcileBusinessContext } = await load();
    const r = await reconcileBusinessContext();
    expect(r).toMatchObject({ epochChanged: true, branchCleared: true });
    expect(localStorage.getItem('app_branch_id')).toBeNull();
    expect(localStorage.getItem('myshop.dataEpoch')).toBe('E1');
    expect(localStorage.getItem('auth_token')).toBe('x.e30.y'); // local sign-in untouched
    expect(localStorage.getItem('theme')).toBe('dark'); // harmless preferences untouched
  });

  it('when the service cannot be asked nothing is changed', async () => {
    shop.down = true;
    localStorage.setItem('app_branch_id', 'branch-A');
    const { reconcileBusinessContext } = await load();
    expect(await reconcileBusinessContext()).toEqual({ epochChanged: false, branchCleared: false, terminalCleared: false });
    expect(localStorage.getItem('app_branch_id')).toBe('branch-A');
  });
});

describe('after a restore (both directions)', () => {
  it('Full Replace Restore A -> B and Restore Previous State B -> A: the screen follows the shop each time and ends with working requests', async () => {
    // the app was used on the old shop: branch A selected
    shop = { branches: [{ id: 'branch-A', name: 'Main Store' }], terminals: [{ id: 'term-1' }], epoch: 'E1' };
    localStorage.setItem('app_branch_id', 'branch-A');
    localStorage.setItem('myshop.dataEpoch', 'E1');
    let ctx = await load();
    expect((await ctx.reconcileBusinessContext()).branchCleared).toBe(false);
    await ctx.api.get('/shop/products');
    expect(seen[seen.length - 1].branch).toBe('branch-A');

    // Full Replace Restore: the shop now has branch B (same name), a new epoch
    shop = { branches: [{ id: 'branch-B', name: 'Main Store' }], terminals: [{ id: 'term-1' }], epoch: 'E2' };
    await ctx.onShopDataReplaced(); // what the restore screen does before reloading
    expect(localStorage.getItem('app_branch_id')).toBeNull();
    ctx = await load(); // the reload
    await ctx.reconcileBusinessContext();
    await expect(ctx.api.get('/shop/products')).resolves.toEqual([]); // succeeds (a valid, empty list from the fake), no 403
    expect(seen[seen.length - 1].branch).toBeNull();
    // the owner picks the restored branch B
    localStorage.setItem('app_branch_id', 'branch-B'); ctx.api.setBranchId('branch-B');

    // Restore Previous State: back to branch A and epoch E3. This time the page reloads by itself (maintenance screen) WITHOUT the restore screen clearing anything
    shop = { branches: [{ id: 'branch-A', name: 'Main Store' }], terminals: [{ id: 'term-1' }], epoch: 'E3' };
    ctx = await load();
    const r = await ctx.reconcileBusinessContext();
    expect(r).toMatchObject({ epochChanged: true, branchCleared: true }); // B is not a branch of the shop any more
    await expect(ctx.api.get('/shop/products')).resolves.toEqual([]);
    expect(localStorage.getItem('myshop.dataEpoch')).toBe('E3');
  });

  it('onShopDataReplaced drops branch, terminal and offline copies but never the sign-in or preferences', async () => {
    localStorage.setItem('app_branch_id', 'branch-A');
    localStorage.setItem('pos_assigned_terminal_id', 'term-1');
    const { onShopDataReplaced } = await load();
    await onShopDataReplaced();
    expect(localStorage.getItem('app_branch_id')).toBeNull();
    expect(localStorage.getItem('pos_assigned_terminal_id')).toBeNull();
    expect(mirror.cleared).toBe(1);
    expect(localStorage.getItem('auth_token')).toBe('x.e30.y');
    expect(localStorage.getItem('tenant_id')).toBe('tenant_local');
    expect(localStorage.getItem('theme')).toBe('dark');
  });
});
