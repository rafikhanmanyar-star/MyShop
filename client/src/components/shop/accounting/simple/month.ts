/** Month helpers for the Accounting simple tabs. A month is `YYYY-MM` in the shop's (browser's) local time. */

export type MonthKey = string;

export interface MonthRange {
  key: MonthKey;
  /** First and last calendar day, `YYYY-MM-DD` (expenses, reports). */
  fromYmd: string;
  toYmd: string;
  /** Local midnight of the first day, as an instant. */
  fromIso: string;
  /** Last millisecond of the month (endpoints that include `to`). */
  toIsoInclusive: string;
  /** Local midnight of the next month (endpoints that exclude `to`). */
  toIsoExclusive: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function monthKeyOf(d: Date): MonthKey {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function isMonthKey(v: string | null | undefined): v is MonthKey {
  return !!v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

export function shiftMonth(key: MonthKey, by: number): MonthKey {
  const [y, m] = key.split('-').map(Number);
  return monthKeyOf(new Date(y, m - 1 + by, 1));
}

export function monthRange(key: MonthKey): MonthRange {
  const [y, m] = key.split('-').map(Number);
  const start = new Date(y, m - 1, 1);
  const next = new Date(y, m, 1);
  const last = new Date(y, m, 0);
  return {
    key,
    fromYmd: `${y}-${pad(m)}-01`,
    toYmd: `${y}-${pad(m)}-${pad(last.getDate())}`,
    fromIso: start.toISOString(),
    toIsoInclusive: new Date(next.getTime() - 1).toISOString(),
    toIsoExclusive: next.toISOString(),
  };
}

/** "September 2026" (withYear) or "September". */
export function monthLabel(key: MonthKey, withYear = true): string {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-GB', withYear ? { month: 'long', year: 'numeric' } : { month: 'long' });
}

/** A stored date or timestamp → `YYYY-MM-DD` (date-only strings are kept as they are). */
export function ymdOf(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10)) && v.length <= 10) return v;
  const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function inMonth(v: unknown, r: MonthRange): boolean {
  const d = ymdOf(v);
  return d >= r.fromYmd && d <= r.toYmd;
}

/** "25 Sep" */
export function dayLabel(ymd: string): string {
  const d = new Date(`${ymd.slice(0, 10)}T12:00:00`);
  return Number.isNaN(d.getTime()) ? ymd : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
