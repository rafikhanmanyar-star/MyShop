import React, { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { canReachServer } from '../config/connectivity';
import { useAuth } from './AuthContext';
import { shiftsApi } from '../services/shopApi';

export interface CashierShift {
  id: string;
  tenant_id: string;
  cashier_id: string;
  terminal_id: string;
  opening_cash: number;
  opening_time: string;
  closing_cash_expected: number | null;
  closing_cash_actual: number | null;
  variance_amount: number | null;
  variance_reason: string | null;
  status: 'open' | 'closed';
  handed_over_to: string | null;
  closing_time: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShiftStats {
  totalSales: number;
  totalTransactions: number;
  averageBillValue: number;
  totalItemsSold: number;
  paymentBreakdown: { method: string; amount: number }[];
  cashCollected: number;
  riderCashReceived?: number;
  cardCollected: number;
  bankTransfer: number;
  mobileWallet: number;
  creditSales: number;
  totalRefundAmount: number;
  refundCount: number;
  pettyCashUsed: number;
  shiftExpenses: number;
  expectedCash: number;
}

interface ShiftsContextValue {
  currentShift: CashierShift | null;
  currentTerminalId: string | null;
  setCurrentTerminalId: (id: string | null) => void;
  refreshCurrentShift: () => Promise<void>;
  startShift: (terminalId: string, openingCash: number) => Promise<CashierShift>;
  isLoading: boolean;
  error: string | null;
}

const ShiftsContext = createContext<ShiftsContextValue | undefined>(undefined);

/** The till keeps the open shift it last loaded (per user) for a reload while the service is unreachable (UAT F17). */
const shiftKey = (userId: string) => `myshop:currentShift:v1:${userId}`;
function keepShift(userId: string, shift: CashierShift | null) {
  try {
    if (shift && shift.status === 'open') localStorage.setItem(shiftKey(userId), JSON.stringify(shift));
    else localStorage.removeItem(shiftKey(userId));
  } catch {
    /* storage unavailable */
  }
}
function keptShift(userId: string): CashierShift | null {
  try {
    const raw = localStorage.getItem(shiftKey(userId));
    return raw ? (JSON.parse(raw) as CashierShift) : null;
  } catch {
    return null;
  }
}

export function ShiftsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [currentShift, setCurrentShift] = useState<CashierShift | null>(null);
  const [currentTerminalId, setCurrentTerminalId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshCurrentShift = useCallback(async () => {
    if (!user || (user.role !== 'pos_cashier' && user.role !== 'admin')) {
      setCurrentShift(null);
      setIsLoading(false);
      return;
    }
    setError(null);
    setIsLoading(true);
    try {
      const shift = await shiftsApi.getCurrent(currentTerminalId ?? undefined);
      setCurrentShift(shift);
      keepShift(String((user as any).id ?? (user as any).userId ?? ''), shift);
    } catch (e: any) {
      setError(e?.message || e?.error || 'Failed to load shift');
      // Service unreachable (the till is offline): keep the shift already loaded. Clearing it made the next offline
      // sale queue with no shift, so the owner could not match it to the drawer that took its cash (UAT F17).
      const unreachable = !!e?.connectivity || e?.status === 0 || e instanceof TypeError || !canReachServer();
      if (!unreachable) setCurrentShift(null);
      // Reloaded while offline: nothing loaded yet, so use the open shift this till last loaded for this user.
      else setCurrentShift((prev) => prev ?? keptShift(String((user as any).id ?? (user as any).userId ?? '')));
    } finally {
      setIsLoading(false);
    }
  }, [user, currentTerminalId]);

  useEffect(() => {
    refreshCurrentShift();
    const t = setInterval(refreshCurrentShift, 60000);
    // WP-06: reload the shift when the MyShop service answers again.
    const onReconnected = () => void refreshCurrentShift();
    window.addEventListener('app:reconnected', onReconnected);
    return () => {
      clearInterval(t);
      window.removeEventListener('app:reconnected', onReconnected);
    };
  }, [refreshCurrentShift]);

  const startShift = useCallback(async (terminalId: string, openingCash: number): Promise<CashierShift> => {
    const shift = await shiftsApi.start(terminalId, openingCash);
    setCurrentShift(shift);
    keepShift(String((user as any)?.id ?? (user as any)?.userId ?? ''), shift);
    setCurrentTerminalId(terminalId);
    return shift;
  }, [user]);

  const value: ShiftsContextValue = {
    currentShift,
    currentTerminalId,
    setCurrentTerminalId,
    refreshCurrentShift,
    startShift,
    isLoading,
    error,
  };

  return <ShiftsContext.Provider value={value}>{children}</ShiftsContext.Provider>;
}

export function useShifts(): ShiftsContextValue {
  const ctx = useContext(ShiftsContext);
  if (ctx === undefined) {
    return {
      currentShift: null,
      currentTerminalId: null,
      setCurrentTerminalId: () => {},
      refreshCurrentShift: async () => {},
      startShift: async () => ({} as CashierShift),
      isLoading: false,
      error: null,
    };
  }
  return ctx;
}
