/** Small building blocks shared by the Accounting simple tabs. */
import React from 'react';
import KpiTile from '../../../ui/KpiTile';
import { fmtMoney } from '../../../corrections/correctionText';
import type { Loaded } from './moneyData';

export const money = (v: number | null | undefined) => fmtMoney(v == null ? v : Math.round(v));
/** Table figure without the currency prefix ("861,400", "−8,400"). */
export const amt = (v: number | null | undefined) => {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = Math.abs(Math.round(v)).toLocaleString('en-US');
  return v < 0 ? `−${s}` : s;
};

/** A figure the app cannot show yet. The owner id stays out of sight (data-owner). */
export function NotYet({ owner = 'WP-22', children, className = '' }: { owner?: string; children: React.ReactNode; className?: string }) {
  return (
    <span data-owner={owner} className={`text-caption text-fg-subtle ${className}`}>
      Not available yet: {children}
    </span>
  );
}

/** KPI tile fed by a load: shows "…" while loading and "Couldn't load" (with the reason as a title) on failure. */
export function LoadedTile<T>({
  label,
  load,
  value,
  hint,
  tone,
}: {
  label: string;
  load: Loaded<T>;
  value: (d: T) => React.ReactNode;
  hint?: (d: T) => React.ReactNode;
  tone?: 'ok' | 'warn';
}) {
  const border = tone === 'ok' ? '!border-success' : tone === 'warn' ? '!border-warning' : '';
  const color = tone === 'ok' ? 'text-success' : tone === 'warn' ? 'text-warning' : '';
  if (load.loading && load.data == null) return <KpiTile label={label} value={<span className="text-fg-subtle">…</span>} className={border} />;
  if (load.data == null)
    return <KpiTile label={label} value={<span className="text-fg-subtle">—</span>} hint={<span title={load.error ?? undefined}>Couldn't load</span>} className={border} />;
  return <KpiTile label={label} value={<span className={`num ${color}`}>{value(load.data)}</span>} hint={hint?.(load.data)} className={border} />;
}

/** KPI tile for a figure no endpoint provides yet. */
export function UnavailableTile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <KpiTile label={label} value={<span className="text-fg-subtle">—</span>} hint={<NotYet>{children}</NotYet>} className="opacity-80" />
  );
}

/** Two-column label / amount table (prototype `.t` without a header). */
export function MoneyTable({ rows, caption }: { caption: string; rows: { label: React.ReactNode; value: React.ReactNode; tone?: 'muted' | 'bad' | 'strong' }[] }) {
  return (
    <table className="w-full text-sm" aria-label={caption}>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-b border-border last:border-0">
            <td className={`px-4 py-2 ${r.tone === 'muted' ? 'text-fg-muted' : 'text-fg'}`}>{r.label}</td>
            <td
              className={`num px-4 py-2 text-right ${
                r.tone === 'bad' ? 'text-danger' : r.tone === 'muted' ? 'text-fg-muted' : r.tone === 'strong' ? 'font-semibold text-fg' : 'text-fg'
              }`}
            >
              {r.value}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Body of a card fed by a load: loading, error, or the content. */
export function LoadBody<T>({ load, children }: { load: Loaded<T>; children: (d: T) => React.ReactNode }) {
  if (load.loading && load.data == null) return <p className="px-4 py-3 text-sm text-fg-subtle">Loading…</p>;
  if (load.data == null)
    return (
      <p className="px-4 py-3 text-sm text-danger">
        Couldn't load{load.error ? `: ${load.error}` : ''}.{' '}
        <button type="button" className="text-brand underline" onClick={load.reload}>
          Try again
        </button>
      </p>
    );
  return <>{children(load.data)}</>;
}
