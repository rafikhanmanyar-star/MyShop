/**
 * ONE way for the app to learn that shop data changed (1.2.14).
 *
 * Before: every screen listened to the raw `shop:realtime` window event with its own rules: POS/Items stock waited a fixed 15 s and only on
 * /pos or /inventory, the inventory catalogue only reacted to `inventory_updated` (an event the server never sends for a return), the
 * Dashboard waited 3 s, and the screen that made the change announced nothing: it waited for the server's stream to come back. That is why
 * a return "completed" but the numbers showed up late, after a refresh.
 *
 * Now:
 *  - the screen that made a change announces it the moment the API answered success (`announceShopDataChanged`); a failed call announces nothing
 *  - the server stream (the other PCs, and the echo of ours) arrives through the same event
 *  - every consumer subscribes with `onShopData` and refreshes through `createCoalescedRunner`: it runs at once, and a change that arrives
 *    while a refresh is running triggers exactly one more run afterwards (never dropped, never piled up, never delayed by a timer)
 */
export const SHOP_REALTIME_EVENT = 'shop:realtime';

/** Events that can change what stock the shelves hold. */
export const STOCK_EVENTS: readonly string[] = ['sale_created', 'sale_corrected', 'sales_return_created', 'inventory_updated'];
/** The server's generic "something was posted" announcement (purchases, expenses, Khata receipts ...). */
export const GENERIC_CHANGE_EVENT = 'daily_report_updated';
/** Everything the Dashboard's figures depend on. */
export const DASHBOARD_EVENTS: readonly string[] = [...STOCK_EVENTS, GENERIC_CHANGE_EVENT];

export interface ShopDataEventDetail { type: string; source?: 'local' | 'stream'; [key: string]: unknown }

/** Tell every screen that committed data changed. Call it only after the API reported success. */
export function announceShopDataChanged(type: string, detail: Record<string, unknown> = {}): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ShopDataEventDetail>(SHOP_REALTIME_EVENT, { detail: { ...detail, type, source: 'local' } }));
}

/** Subscribe to the given event types (or every type with `'*'`). Returns the unsubscribe function. */
export function onShopData(types: readonly string[] | '*', handler: (detail: ShopDataEventDetail) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (e: Event) => {
    const d = (e as CustomEvent<ShopDataEventDetail>).detail;
    if (!d || typeof d.type !== 'string') return;
    if (types === '*' || types.includes(d.type)) handler(d);
  };
  window.addEventListener(SHOP_REALTIME_EVENT, listener);
  return () => window.removeEventListener(SHOP_REALTIME_EVENT, listener);
}

/**
 * Returns `trigger()`. The first call runs `run` immediately. Calls made while it is running are merged into ONE more run after it ends
 * (so data changed during a refresh is always fetched, by a refresh that started after the change). Errors never stop the loop.
 */
export function createCoalescedRunner(run: () => Promise<unknown> | void): () => void {
  let running = false;
  let again = false;
  const loop = async () => {
    running = true;
    try {
      do {
        again = false;
        try { await run(); } catch { /* the caller reports its own failures */ }
      } while (again);
    } finally {
      running = false;
    }
  };
  return () => {
    if (running) { again = true; return; }
    void loop();
  };
}
