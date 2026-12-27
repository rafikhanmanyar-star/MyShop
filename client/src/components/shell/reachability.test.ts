/**
 * WP-06 (AD-8): Simple / Network never send a change while the MyShop service is unreachable; a change is re-checked
 * first (the service may just have come back). Cloud is not affected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ offline: true }));
vi.mock('../../config/edition', async (orig) => ({ ...(await orig<any>()), isOffline: () => ed.offline, IS_STANDALONE: true }));

import { probeHealth, reachability, unreachableText } from './reachability';
import { apiClient } from '../../services/apiClient';

const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

describe('reachability', () => {
  afterEach(() => { vi.unstubAllGlobals(); reachability.state = 'connected'; reachability.recheck = async () => 'connected'; ed.offline = true; });

  it('health: healthy → connected; database down or no answer → unreachable; restore → maintenance', async () => {
    vi.stubGlobal('fetch', vi.fn(() => answer(200, { status: 'healthy', database: 'connected' })));
    expect(await probeHealth()).toBe('connected');
    vi.stubGlobal('fetch', vi.fn(() => answer(200, { status: 'degraded', database: 'disconnected' })));
    expect(await probeHealth()).toBe('unreachable');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    expect(await probeHealth()).toBe('unreachable');
    vi.stubGlobal('fetch', vi.fn(() => answer(200, { status: 'healthy', database: 'connected', maintenance: 'Restoring a backup' })));
    expect(await probeHealth()).toBe('maintenance');
  });

  it('offline editions: a change is not sent while still unreachable after a re-check', async () => {
    const fetchSpy = vi.fn(() => answer(201, { ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    reachability.state = 'unreachable';
    reachability.recheck = vi.fn(async () => 'unreachable' as const);
    await expect(apiClient.post('/shop/expenses', { amount: 5 })).rejects.toMatchObject({ connectivity: true, notSent: true, message: expect.stringMatching(/^Not recorded/) });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reachability.recheck).toHaveBeenCalledTimes(1);
  });

  it('offline editions: the service came back → the change is sent', async () => {
    const fetchSpy = vi.fn(() => answer(201, { ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    reachability.state = 'unreachable';
    reachability.recheck = vi.fn(async () => 'connected' as const);
    await expect(apiClient.post('/shop/expenses', { amount: 5 })).resolves.toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reads are never held back; Cloud is never held back', async () => {
    const fetchSpy = vi.fn(() => answer(200, []));
    vi.stubGlobal('fetch', fetchSpy);
    reachability.state = 'unreachable';
    reachability.recheck = vi.fn(async () => 'unreachable' as const);
    await apiClient.get('/shop/products');
    ed.offline = false;
    await apiClient.post('/shop/expenses', { amount: 5 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(reachability.recheck).not.toHaveBeenCalled();
  });

  it('a request that fails for connectivity asks for an immediate re-check', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    const seen = vi.fn();
    window.addEventListener('myshop:api-unreachable', seen);
    await expect(apiClient.get('/shop/products')).rejects.toMatchObject({ connectivity: true });
    window.removeEventListener('myshop:api-unreachable', seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('banner wording per use of the PC', () => {
    expect(unreachableText('simple')).toMatch(/on this PC stopped/);
    expect(unreachableText('network-main')).toMatch(/this Main computer/);
    expect(unreachableText('network-terminal')).toMatch(/^Can't reach the Main computer/);
  });
});
