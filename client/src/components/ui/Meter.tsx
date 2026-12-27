import React from 'react';

/**
 * Meter — progress against a limit (budget, credit limit). Tone turns warning at `warnAt`
 * and danger at `dangerAt` (fractions of max) unless `tone` is given.
 *
 *   <Meter label="Rent budget" value={spent} max={budget} />
 */
export interface MeterProps {
  value: number;
  max: number;
  label: string;
  tone?: 'brand' | 'ok' | 'warn' | 'bad';
  warnAt?: number;
  dangerAt?: number;
  className?: string;
}

const fill = { brand: 'bg-brand', ok: 'bg-success', warn: 'bg-warning', bad: 'bg-danger' };

export default function Meter({ value, max, label, tone, warnAt = 0.8, dangerAt = 1, className = '' }: MeterProps) {
  const ratio = max > 0 ? value / max : 0;
  const t = tone ?? (ratio >= dangerAt ? 'bad' : ratio >= warnAt ? 'warn' : 'brand');
  const pct = Math.max(0, Math.min(100, ratio * 100));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      className={`h-2 w-full overflow-hidden rounded-full bg-surface-3 ${className}`}
    >
      <div className={`h-full rounded-full ${fill[t]}`} style={{ width: `${pct}%` }} />
    </div>
  );
}
