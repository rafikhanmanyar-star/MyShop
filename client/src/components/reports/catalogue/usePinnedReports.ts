/**
 * Pinned and recently opened reports, kept in this browser per user (there is no server preference for reports).
 */
import { useCallback, useEffect, useState } from 'react';

const PIN_PREFIX = 'myshop.reports.pins.';
const RECENT_PREFIX = 'myshop.reports.recent.';
const RECENT_MAX = 4;

function read(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function write(key: string, v: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage blocked: pins last for this visit only */
  }
}

export function usePinnedReports(userId: string | undefined) {
  const who = userId || 'anon';
  const pinKey = PIN_PREFIX + who;
  const recentKey = RECENT_PREFIX + who;
  const [pins, setPins] = useState<string[]>(() => read(pinKey));
  const [recent, setRecent] = useState<string[]>(() => read(recentKey));

  useEffect(() => {
    setPins(read(pinKey));
    setRecent(read(recentKey));
  }, [pinKey, recentKey]);

  const togglePin = useCallback(
    (key: string) => {
      setPins((prev) => {
        const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
        write(pinKey, next);
        return next;
      });
    },
    [pinKey]
  );

  const markOpened = useCallback(
    (key: string) => {
      setRecent((prev) => {
        if (prev[0] === key) return prev;
        const next = [key, ...prev.filter((k) => k !== key)].slice(0, RECENT_MAX);
        write(recentKey, next);
        return next;
      });
    },
    [recentKey]
  );

  return { pins, togglePin, recent, markOpened, isPinned: (key: string) => pins.includes(key) };
}

export type PinnedReports = ReturnType<typeof usePinnedReports>;
