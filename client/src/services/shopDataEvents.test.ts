/** 1.2.14: the one mechanism every screen uses to learn that shop data changed (services/shopDataEvents). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { announceShopDataChanged, createCoalescedRunner, onShopData, STOCK_EVENTS } from './shopDataEvents';

const offs: Array<() => void> = [];
afterEach(() => { offs.splice(0).forEach((f) => f()); });

describe('announce / subscribe', () => {
  it('a local announcement reaches subscribers synchronously, tagged local', () => {
    const got: any[] = [];
    offs.push(onShopData(['sales_return_created'], (d) => got.push(d)));
    announceShopDataChanged('sales_return_created', { returnId: 'r1' });
    expect(got).toEqual([{ type: 'sales_return_created', returnId: 'r1', source: 'local' }]);
  });

  it('only the subscribed types are delivered; "*" gets everything; unsubscribe stops delivery', () => {
    const a: string[] = []; const all: string[] = [];
    const offA = onShopData(['sale_created'], (d) => a.push(d.type));
    offs.push(onShopData('*', (d) => all.push(d.type)));
    announceShopDataChanged('sale_created'); announceShopDataChanged('sales_return_created');
    offA();
    announceShopDataChanged('sale_created');
    expect(a).toEqual(['sale_created']);
    expect(all).toEqual(['sale_created', 'sales_return_created', 'sale_created']);
  });

  it('the server stream\'s events arrive through the same listener (source stream)', () => {
    const got: any[] = [];
    offs.push(onShopData(STOCK_EVENTS, (d) => got.push([d.type, d.source])));
    window.dispatchEvent(new CustomEvent('shop:realtime', { detail: { type: 'sales_return_created', source: 'stream' } }));
    window.dispatchEvent(new CustomEvent('shop:realtime', { detail: { type: 'heartbeat' } })); // not a stock event
    window.dispatchEvent(new CustomEvent('shop:realtime', { detail: undefined })); // malformed: ignored
    expect(got).toEqual([['sales_return_created', 'stream']]);
  });

  it('a return is a stock-changing event (the 1.2.13 catalogue ignored it)', () => {
    expect(STOCK_EVENTS).toContain('sales_return_created');
    expect(STOCK_EVENTS).toContain('sale_corrected');
  });
});

describe('createCoalescedRunner: immediate, single-flight, no change lost', () => {
  it('runs at once (no timer) on the first call', () => {
    const run = vi.fn().mockResolvedValue(undefined);
    createCoalescedRunner(run)();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('changes that arrive during a run are merged into exactly ONE more run after it', async () => {
    let release!: () => void;
    const run = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }))
      .mockResolvedValue(undefined);
    const trigger = createCoalescedRunner(run);
    trigger();
    trigger(); trigger(); trigger(); // three changes while the first run is in flight
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(run).toHaveBeenCalledTimes(2); // not 4
  });

  it('after it went idle the next change runs at once again; a failing run never stops the loop', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const trigger = createCoalescedRunner(run);
    trigger();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 5));
    trigger();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  });
});
