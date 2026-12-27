import { useEffect } from 'react';
import { getApiBaseUrl } from '../../config/apiUrl';
import { CLIENT_HEADER } from '../../services/apiClient';
import { SHOP_REALTIME_EVENT } from '../../services/shopDataEvents';

/** Server events the screens react to (everything else on the stream, e.g. heartbeats, is ignored). */
const FORWARDED = new Set(['inventory_updated', 'daily_report_updated', 'sales_return_created', 'sale_created']);

/**
 * Subscribes to `/shop/realtime/stream` (PostgreSQL NOTIFY) and re-dispatches the shop's change events on the window as `shop:realtime`
 * (see services/shopDataEvents).
 *
 * 1.2.14: it used to give up for good when the stream ended cleanly (the server restarted, the connection was recycled): no more events
 * until the app was reloaded. It now reconnects after ANY end, re-reads the sign-in each time, and after a RE-connection announces a catch-up
 * (`daily_report_updated`) so changes missed during the gap are fetched.
 */
export default function ShopRealtimeBridge() {
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let connectedBefore = false;

    const dispatch = (detail: Record<string, unknown>) =>
      window.dispatchEvent(new CustomEvent(SHOP_REALTIME_EVENT, { detail: { ...detail, source: 'stream' } }));

    const later = () => {
      if (controller.signal.aborted) return;
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15_000);
    };

    async function connect() {
      if (controller.signal.aborted) return;
      const token = localStorage.getItem('auth_token');
      if (!token) return later();
      try {
        const response = await fetch(`${getApiBaseUrl()}/shop/realtime/stream`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', ...CLIENT_HEADER },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) return later();
        delay = 1000;
        if (connectedBefore) dispatch({ type: 'daily_report_updated', reason: 'reconnected' });
        connectedBefore = true;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const payload = JSON.parse(line.slice(6));
              if (FORWARDED.has(payload.type)) dispatch(payload);
              if (payload.type === 'settings_edit_lock_changed') {
                window.dispatchEvent(new CustomEvent('shop:settings-lock-changed', { detail: payload }));
              }
            } catch {
              /* a malformed line is ignored */
            }
          }
        }
      } catch {
        if (controller.signal.aborted) return;
      }
      later(); // the stream ended (cleanly or not): connect again
    }

    void connect();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return null;
}
