import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';

type RiderState = {
  fulfillment?: 'cloud'|'hybrid';
  tenantId?: string;
  shopSlug: string;
  token: string | null;
  riderName: string | null;
  riderId: string | null;
};

type Ctx = RiderState & {
  setSession: (s: Partial<RiderState>) => void;
  logout: () => void;
};

const RiderContext = createContext<Ctx | null>(null);

import { queryClient } from '../lib/queryClient';
const STORAGE = 'rider_session_v2';

function loadSession(): RiderState {
  try {
    const raw = sessionStorage.getItem(STORAGE);
    if (!raw) return { shopSlug: '', token: null, riderName: null, riderId: null };
    const s = JSON.parse(raw) as RiderState;
    if (!s.tenantId || !s.riderId || !s.fulfillment) throw Error('Session upgrade');
    if (s.token) sessionStorage.setItem('rider_token', s.token);
    return s;
  } catch {
    return { shopSlug: '', token: null, riderName: null, riderId: null };
  }
}

export function RiderProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<RiderState>(() => loadSession());

  const setSession = useCallback((s: Partial<RiderState>) => {
    setState((prev) => {
      const next = { ...prev, ...s };
      try {
        sessionStorage.setItem(STORAGE, JSON.stringify(next));
        if (next.token) sessionStorage.setItem('rider_token', next.token);
        else sessionStorage.removeItem('rider_token');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const logout = useCallback(() => {
    queryClient.clear();
    setState({ shopSlug: state.shopSlug, token: null, riderName: null, riderId: null });
    sessionStorage.removeItem(STORAGE);
    sessionStorage.removeItem('rider_token');
  }, [state.shopSlug]);

  const value = useMemo(
    () => ({
      ...state,
      setSession,
      logout,
    }),
    [state, setSession, logout]
  );

  return <RiderContext.Provider value={value}>{children}</RiderContext.Provider>;
}

export function useRider() {
  const c = useContext(RiderContext);
  if (!c) throw new Error('useRider outside RiderProvider');
  return c;
}
