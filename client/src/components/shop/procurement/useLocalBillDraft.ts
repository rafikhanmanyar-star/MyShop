/**
 * Bill page: keeps the new bill being typed on this PC (localStorage, 500 ms after the last change), so a
 * closed window or restart does not lose it. Only for a new bill; a saved draft lives on the server via
 * "Save draft". Nothing here posts, saves to the server or changes stock.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface LocalBillDraft<F> {
  form: F;
  vendorSearch: string;
  savedAt: string;
}

const keyFor = () => {
  let tenant = '';
  try {
    tenant = localStorage.getItem('tenant_id') ?? '';
  } catch {
    /* storage blocked */
  }
  return `myshop.purchaseBill.localDraft.${tenant || 'default'}`;
};

export function readLocalBillDraft<F>(): LocalBillDraft<F> | null {
  try {
    const raw = localStorage.getItem(keyFor());
    if (!raw) return null;
    const d = JSON.parse(raw) as LocalBillDraft<F>;
    return d && typeof d === 'object' && d.form ? d : null;
  } catch {
    return null;
  }
}

export function clearLocalBillDraft(): void {
  try {
    localStorage.removeItem(keyFor());
  } catch {
    /* storage blocked */
  }
}

/**
 * `active`: the bill page is open for a new bill. `hasContent`: worth keeping (a supplier or a line).
 * Returns the time of the last local save and `clear()` (cancels a pending save and removes the copy).
 */
export function useLocalBillDraft<F>(active: boolean, hasContent: boolean, form: F, vendorSearch: string) {
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!active || !hasContent) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      const at = new Date().toISOString();
      try {
        localStorage.setItem(keyFor(), JSON.stringify({ form, vendorSearch, savedAt: at } satisfies LocalBillDraft<F>));
        setSavedAt(at);
      } catch {
        /* storage full or blocked: the bill stays on screen */
      }
    }, 500);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [active, hasContent, form, vendorSearch]);

  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    clearLocalBillDraft();
    setSavedAt(null);
  }, []);

  return { savedAt, setSavedAt, clear };
}
