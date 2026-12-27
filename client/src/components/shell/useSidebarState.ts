import { useCallback, useEffect, useState } from 'react';

const storageKey = (userId: string | undefined) => `myshop.sidebar.collapsed.${userId ?? 'anon'}`;

function readStored(userId: string | undefined): boolean | null {
  try {
    const v = localStorage.getItem(storageKey(userId));
    return v === '1' ? true : v === '0' ? false : null;
  } catch {
    return null;
  }
}

/**
 * Sidebar collapse rules (brief §4.1 + prototype v11: expanded everywhere, auto-collapsed on POS):
 *  1. Collapsed on `/pos` (the toggle can expand it temporarily there).
 *  2. Otherwise the user's stored choice; default expanded.
 */
export function resolveCollapsed(args: { isPos: boolean; posExpanded: boolean; stored: boolean | null }): boolean {
  if (args.isPos) return !args.posExpanded;
  return args.stored ?? false;
}

export function useSidebarState(pathname: string, userId: string | undefined) {
  const isPos = pathname === '/pos';
  const [stored, setStored] = useState<boolean | null>(() => readStored(userId));
  const [posExpanded, setPosExpanded] = useState(false);

  useEffect(() => setStored(readStored(userId)), [userId]);
  useEffect(() => {
    if (!isPos) setPosExpanded(false);
  }, [isPos]);
  const collapsed = resolveCollapsed({ isPos, posExpanded, stored });

  const toggle = useCallback(() => {
    if (isPos) {
      setPosExpanded((v) => !v);
      return;
    }
    const next = !collapsed;
    setStored(next);
    try {
      localStorage.setItem(storageKey(userId), next ? '1' : '0');
    } catch {
      /* private mode: keep the in-memory choice */
    }
  }, [collapsed, isPos, userId]);

  return { collapsed, toggle };
}
