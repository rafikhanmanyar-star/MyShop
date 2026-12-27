import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiBaseUrl } from '../../config/apiUrl';

export type ServerHealth = 'unknown' | 'ok' | 'down';

/**
 * Offline editions: is the local / Main-PC API answering? Polls `/api/health` every `intervalMs`
 * while the window is visible. WP-06 replaces this with the full connectivity model.
 */
export function useServerHealth(enabled: boolean, intervalMs = 10_000) {
  const [health, setHealth] = useState<ServerHealth>('unknown');
  const [nextCheckAt, setNextCheckAt] = useState<number>(() => Date.now() + intervalMs);
  const inFlight = useRef(false);

  const check = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`${getApiBaseUrl()}/health`, { signal: ctrl.signal, cache: 'no-store' });
      const body = res.ok ? await res.json().catch(() => null) : null;
      setHealth(res.ok && body?.database !== 'disconnected' ? 'ok' : 'down');
    } catch {
      setHealth('down');
    } finally {
      window.clearTimeout(timer);
      inFlight.current = false;
      setNextCheckAt(Date.now() + intervalMs);
    }
  }, [intervalMs]);

  useEffect(() => {
    if (!enabled) return;
    void check();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void check();
    }, intervalMs);
    const onVisible = () => document.visibilityState === 'visible' && void check();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, intervalMs, check]);

  return { health, retry: check, nextCheckAt };
}
