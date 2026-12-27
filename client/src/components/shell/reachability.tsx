import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getApiBaseUrl } from '../../config/apiUrl';
import { isOffline } from '../../config/edition';

/**
 * WP-06 (AD-8): in Simple and Network the only thing that matters is "can this screen reach the MyShop service?"
 * (this PC's, or the Main computer's). Internet status never matters and navigator.onLine is not used.
 *   connected   /api/health answers healthy
 *   unreachable no answer, an error, or the database is down (nothing can be saved)
 *   maintenance a backup is being restored (MaintenanceOverlay)
 * Checks every 10 s while connected; when unreachable after 2, 4, 8, 16, then every 30 s; at once after any request
 * that failed for connectivity. On the way back it fires `app:reconnected` so data screens reload. Cloud: always
 * "connected" here (Cloud keeps its own offline model).
 */
export type Reach = 'unknown' | 'connected' | 'unreachable' | 'maintenance';
export const API_UNREACHABLE_EVENT = 'myshop:api-unreachable';
export const RECONNECTED_EVENT = 'app:reconnected';
const BACKOFF = [2000, 4000, 8000, 16000, 30000];

interface ReachCtx {
  state: Reach;
  nextCheckAt: number;
  justReconnected: boolean;
  /** Check now; resolves to the new state. */
  recheck: () => Promise<Reach>;
}

const Ctx = createContext<ReachCtx>({ state: 'connected', nextCheckAt: 0, justReconnected: false, recheck: async () => 'connected' });

/** For code outside React (apiClient): the provider registers its live state and recheck here. */
export const reachability: { state: Reach; recheck: () => Promise<Reach> } = { state: 'connected', recheck: async () => 'connected' };

export async function probeHealth(timeoutMs = 4000): Promise<Reach> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${getApiBaseUrl()}/health`, { signal: ctrl.signal, cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (body?.maintenance) return 'maintenance';
    return res.ok && body?.status === 'healthy' && body?.database !== 'disconnected' ? 'connected' : 'unreachable';
  } catch {
    return 'unreachable';
  } finally {
    window.clearTimeout(timer);
  }
}

export function ReachabilityProvider({ children }: { children: React.ReactNode }) {
  const enabled = isOffline();
  const [state, setState] = useState<Reach>(enabled ? 'unknown' : 'connected');
  const [nextCheckAt, setNextCheckAt] = useState(() => Date.now() + 10_000);
  const [justReconnected, setJustReconnected] = useState(false);
  const failures = useRef(0);
  const timer = useRef<number | null>(null);
  const inFlight = useRef<Promise<Reach> | null>(null);
  const last = useRef<Reach>(state);

  const schedule = useCallback((ms: number, run: () => void) => {
    if (timer.current) window.clearTimeout(timer.current);
    setNextCheckAt(Date.now() + ms);
    timer.current = window.setTimeout(run, ms);
  }, []);

  const recheck = useCallback((): Promise<Reach> => {
    if (!enabled) return Promise.resolve('connected');
    if (inFlight.current) return inFlight.current;
    const p = probeHealth().then((s) => {
      inFlight.current = null;
      const prev = last.current;
      last.current = s;
      setState(s);
      reachability.state = s;
      if (s === 'connected') {
        failures.current = 0;
        if (prev === 'unreachable' || prev === 'maintenance') {
          setJustReconnected(true);
          window.setTimeout(() => setJustReconnected(false), 3000);
          window.dispatchEvent(new CustomEvent(RECONNECTED_EVENT));
        }
        schedule(10_000, () => void recheck());
      } else {
        const ms = BACKOFF[Math.min(failures.current, BACKOFF.length - 1)];
        failures.current += 1;
        schedule(ms, () => void recheck());
      }
      return s;
    });
    inFlight.current = p;
    return p;
  }, [enabled, schedule]);

  useEffect(() => {
    reachability.recheck = recheck;
    if (!enabled) return;
    void recheck();
    const onFail = () => void recheck();
    const onVisible = () => document.visibilityState === 'visible' && void recheck();
    window.addEventListener(API_UNREACHABLE_EVENT, onFail);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener(API_UNREACHABLE_EVENT, onFail);
      document.removeEventListener('visibilitychange', onVisible);
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [enabled, recheck]);

  const value = useMemo(() => ({ state, nextCheckAt, justReconnected, recheck }), [state, nextCheckAt, justReconnected, recheck]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useReachability(): ReachCtx {
  return useContext(Ctx);
}

/** Why a save button is disabled right now (Simple / Network), or null when saving is possible. */
export function useSaveBlocked(): string | null {
  const { state } = useReachability();
  if (!isOffline()) return null;
  if (state === 'unreachable') return "Can't reach the MyShop service; nothing can be saved until it answers again. The screen keeps what you typed.";
  if (state === 'maintenance') return 'A backup is being restored; saving is paused for about a minute.';
  return null;
}

/** Text of the red bar: this PC or the Main computer (a counter names it). */
export function unreachableText(mode: string): string {
  if (mode === 'network-terminal') {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    return `Can't reach the Main computer${host ? ` (${host})` : ''}. Cart is kept.`;
  }
  if (mode === 'network-main') return 'The MyShop service on this Main computer is not answering. Cart is kept.';
  return 'The MyShop service on this PC stopped. Cart is kept.';
}
