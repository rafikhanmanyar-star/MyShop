/**
 * Calendar date (YYYY-MM-DD) of a date the API sent. Dates stored without a time zone arrive as local
 * midnight in UTC ISO ("2026-09-23T19:00:00.000Z" for 24 Sep in Pakistan); slicing that ISO string gives
 * the previous day, so read it back in local time.
 */
export function localYmd(v: unknown): string {
  const s = String(v ?? '');
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
