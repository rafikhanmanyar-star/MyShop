/**
 * WP-21: the day's state at the counter (Simple). Replaces "Start shift": the day is opened on Day Summary by the
 * owner or an allowed cashier, never from here and never automatically.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { dayApi, type DayCurrent } from '../../../services/shopApi';

export function useDayCurrent(pollMs = 60000) {
  const [cur, setCur] = useState<DayCurrent | null>(null);
  const load = useCallback(() => {
    dayApi.current().then(setCur).catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, pollMs);
    const on = () => load();
    window.addEventListener('app:reconnected', on);
    window.addEventListener('myshop:day-changed', on);
    return () => {
      clearInterval(t);
      window.removeEventListener('app:reconnected', on);
      window.removeEventListener('myshop:day-changed', on);
    };
  }, [load, pollMs]);
  return cur;
}

const label = (ymd: string | null | undefined) => (ymd ? new Date(`${ymd}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');

export default function DayStatus() {
  const cur = useDayCurrent();
  if (!cur) return null;
  if (!cur.day) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-warning bg-warning-soft px-3 py-1.5 text-xs font-semibold text-warning" data-testid="day-status" role="status">
        The day is not open: cash sales wait until it is.
        <Link to="/day" className="underline">{cur.canControl ? 'Open the day' : 'Day Summary'}</Link>
      </div>
    );
  }
  if (cur.missedClose) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-warning bg-warning-soft px-3 py-1.5 text-xs font-semibold text-warning" data-testid="day-status" role="status">
        The day of {label(cur.day.businessDate)} was not closed.
        <Link to="/day" className="underline">Close it</Link>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 text-xs font-semibold text-fg-muted" data-testid="day-status">
      <span className="size-1.5 rounded-full bg-success" aria-hidden /> Day open · {label(cur.day.businessDate)}
    </div>
  );
}
