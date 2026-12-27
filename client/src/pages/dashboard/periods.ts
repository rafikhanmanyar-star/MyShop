/**
 * Dashboard periods and number formatting (prototype PAGES.dashboard filter row).
 * Every range is in the shop's timezone: `dayKeys` are YYYY-MM-DD, `fromIso`/`toIso` the UTC bounds.
 */
import {
  calendarDayBoundsIso,
  lastYmdDaysInTimezone,
  monthToDateRangeIso,
} from '../../utils/shopTimezone';

export type PeriodId = 'today' | '7d' | '30d' | 'mtd';

export const PERIODS: { id: PeriodId; label: string; short: string }[] = [
  { id: 'today', label: 'Today', short: 'today' },
  { id: '7d', label: 'Last 7 days', short: '7 days' },
  { id: '30d', label: 'Last 30 days', short: '30 days' },
  { id: 'mtd', label: 'Month to date', short: 'this month' },
];

export interface DayRange {
  dayKeys: string[];
  fromYmd: string;
  toYmd: string;
  fromIso: string;
  toIso: string;
}

function rangeOf(dayKeys: string[], tz: string): DayRange {
  const fromYmd = dayKeys[0];
  const toYmd = dayKeys[dayKeys.length - 1];
  return {
    dayKeys,
    fromYmd,
    toYmd,
    fromIso: calendarDayBoundsIso(tz, fromYmd).start,
    toIso: calendarDayBoundsIso(tz, toYmd).end,
  };
}

/** The last `n` days ending today, and the `n` days before them. */
export function lastDaysWithPrevious(n: number, tz: string): { current: DayRange; previous: DayRange } {
  const keys = lastYmdDaysInTimezone(n * 2, tz);
  return { current: rangeOf(keys.slice(n), tz), previous: rangeOf(keys.slice(0, n), tz) };
}

export function periodRanges(period: PeriodId, tz: string): { current: DayRange; previous: DayRange } {
  if (period === 'mtd') {
    const keys = monthToDateRangeIso(tz).dayKeys;
    const both = lastDaysWithPrevious(keys.length, tz);
    return { current: rangeOf(keys, tz), previous: both.previous };
  }
  return lastDaysWithPrevious(period === 'today' ? 1 : period === '7d' ? 7 : 30, tz);
}

export function monthRange(tz: string): DayRange {
  return rangeOf(monthToDateRangeIso(tz).dayKeys, tz);
}

/** "Rs 46,120" (no decimals; the dashboard shows whole rupees). */
export function money0(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const s = Math.round(Math.abs(n)).toLocaleString('en-US');
  return `${n < 0 ? '−' : ''}Rs ${s}`;
}

/** Compact figures for chart labels: 1.2k, 1.15M. */
export function fmtK(n: number): string {
  const a = Math.abs(n);
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (a >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

export function num(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
}

/** Percentage change as a KPI delta ("+8.2%"); undefined when there is nothing to compare. */
export function pctDelta(now: number, before: number, goodWhen: 'up' | 'down' = 'up') {
  if (!before) return undefined;
  const pct = ((now - before) / Math.abs(before)) * 100;
  const dir: 'up' | 'down' | 'flat' = Math.abs(pct) < 0.05 ? 'flat' : pct > 0 ? 'up' : 'down';
  return { value: `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`, dir, goodWhen };
}

/** Whole days from a date string to now (0 when missing or in the future). */
export function daysSince(value: string | null | undefined, now = Date.now()): number {
  if (!value) return 0;
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 86_400_000));
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "25 Sep" for a YYYY-MM-DD shop day. */
export function shortDay(ymd: string): string {
  const [, m, d] = ymd.split('-').map(Number);
  return m && d ? `${d} ${MONTHS[m - 1]}` : ymd;
}

export function weekdayOf(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
