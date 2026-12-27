import React from 'react';

/**
 * KpiTile (StatCard) — label, figure, optional delta and sparkline slot. With `onClick` it
 * becomes a keyboard-operable button (used by summary tiles that filter a list).
 *
 *   <KpiTile label="Sales today" value="Rs 46,120" delta={{ value: '+8%', dir: 'up' }} sparkline={<Spark … />} />
 */
export interface KpiTileProps {
  label: React.ReactNode;
  value: React.ReactNode;
  delta?: { value: React.ReactNode; dir: 'up' | 'down' | 'flat'; goodWhen?: 'up' | 'down' };
  hint?: React.ReactNode;
  sparkline?: React.ReactNode;
  selected?: boolean;
  onClick?: () => void;
  className?: string;
  /** `data-testid` of the tile (tests and the layout guard find tiles by it). */
  testId?: string;
}

export default function KpiTile({ label, value, delta, hint, sparkline, selected, onClick, className = '', testId }: KpiTileProps) {
  const good = delta && delta.dir !== 'flat' && delta.dir === (delta.goodWhen ?? 'up');
  const deltaClass = !delta || delta.dir === 'flat' ? 'text-fg-muted' : good ? 'text-success' : 'text-danger';
  const interactive = onClick != null;
  return (
    <div
      data-testid={testId}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-pressed={interactive ? !!selected : undefined}
      onClick={onClick}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
      className={`rounded-lg border bg-surface-1 px-3.5 py-3 shadow-card ${
        selected ? 'border-brand ring-2 ring-brand-soft' : 'border-border'
      } ${interactive ? 'cursor-pointer hover:border-border-strong' : ''} ${className}`}
    >
      <div className="text-xs font-medium text-fg-muted">{label}</div>
      <div className="mt-1 flex items-end justify-between gap-3">
        <div className="text-figure font-bold tracking-[-0.02em] text-fg">{value}</div>
        {sparkline && <div aria-hidden>{sparkline}</div>}
      </div>
      {(delta || hint) && (
        <div className="mt-1 flex items-center gap-2 text-xs">
          {delta && (
            <span className={`num font-semibold ${deltaClass}`}>
              {delta.dir === 'up' ? '▲' : delta.dir === 'down' ? '▼' : '■'} {delta.value}
            </span>
          )}
          {hint && <span className="text-fg-muted">{hint}</span>}
        </div>
      )}
    </div>
  );
}
