/**
 * 1.2.14: the realtime bridge no longer gives up when the server's stream ends cleanly, and announces a catch-up after a RE-connection
 * (changes made while it was disconnected would otherwise stay invisible until a reload).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('../../config/apiUrl', () => ({ getApiBaseUrl: () => 'http://api.test/api' }));
vi.mock('../../services/apiClient', () => ({ CLIENT_HEADER: { 'X-MyShop-Client': 'test' } }));

import ShopRealtimeBridge from './ShopRealtimeBridge';

const stream = (lines: string[], end = true) => {
  const enc = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    body: { getReader: () => ({ read: async () => (i < lines.length ? { done: false, value: enc.encode(lines[i++]) } : (end ? { done: true, value: undefined } : new Promise(() => undefined))) }) },
  } as any;
};

let seen: any[] = [];
const spy = (e: Event) => seen.push((e as CustomEvent).detail);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem('auth_token', 't');
  seen = [];
  window.addEventListener('shop:realtime', spy);
});
afterEach(() => {
  window.removeEventListener('shop:realtime', spy);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('ShopRealtimeBridge', () => {
  it('forwards the shop events (tagged stream) and ignores heartbeats', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream([
      'data: {"type":"connected"}\n\n', 'data: {"type":"heartbeat"}\n\n', 'data: {"type":"sales_return_created","tenantId":"t"}\n\n', 'data: {"type":"sale_created"}\n\n', 'data: {"type":"inventory_updated"}\n\n',
    ], false)));
    render(<ShopRealtimeBridge />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(seen.map((d) => [d.type, d.source])).toEqual([['sales_return_created', 'stream'], ['sale_created', 'stream'], ['inventory_updated', 'stream']]);
  });

  it('reconnects after a CLEAN end of the stream (it used to stop for good) and announces a catch-up', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(stream(['data: {"type":"connected"}\n\n'])) // first stream ends cleanly
      .mockResolvedValue(stream(['data: {"type":"connected"}\n\n'], false)); // second stays open
    vi.stubGlobal('fetch', fetchMock);
    render(<ShopRealtimeBridge />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]); // the first connection announces nothing
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(fetchMock).toHaveBeenCalledTimes(2); // connected again
    expect(seen).toEqual([{ type: 'daily_report_updated', reason: 'reconnected', source: 'stream' }]); // changes made during the gap are fetched
  });

  it('retries after a failure with a growing wait, and re-reads the sign-in each time', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    localStorage.removeItem('auth_token');
    render(<ShopRealtimeBridge />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(fetchMock).not.toHaveBeenCalled(); // not signed in: no request
    localStorage.setItem('auth_token', 't'); // signing in later is picked up by the next attempt
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops for good when the screen goes away', async () => {
    const fetchMock = vi.fn().mockResolvedValue(stream(['data: {"type":"connected"}\n\n']));
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(<ShopRealtimeBridge />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
