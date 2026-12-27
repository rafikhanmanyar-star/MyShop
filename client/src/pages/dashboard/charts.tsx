/**
 * Small SVG charts for the dashboard (prototype areaChart / colChart / stackBar / hbars / spark).
 * Colours come from the chart tokens in index.css (--s1…--s5, --dim), so dark mode follows the theme.
 * Every chart card can switch to a plain table of the same numbers.
 */
import React, { useId, useState } from 'react';
import Card from '../../components/ui/Card';
import { fmtK, money0 } from './periods';
import type { Point } from './dashboardData';

export const SERIES = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--dim)'];
/** Ordered ramp (aging): the same hue, lighter for younger balances. */
export const RAMP_OPACITY = [0.35, 0.55, 0.8, 1];

export function Sparkline({ values, width = 72, height = 22 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (width - 2) + 1).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <polyline points={pts.join(' ')} fill="none" stroke="var(--s1)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Line/area for this period with the previous period in grey on the same axis; hover shows both values. */
export function TrendChart({ labels, current, previous, height = 190 }: { labels: string[]; current: number[]; previous: number[]; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const w = 640;
  const pad = { l: 44, r: 8, t: 10, b: 22 };
  const max = Math.max(1, ...current, ...previous);
  const n = Math.max(current.length, 1);
  const x = (i: number) => pad.l + (n === 1 ? 0 : (i / (n - 1)) * (w - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / max) * (height - pad.t - pad.b);
  const line = (vals: number[]) => vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line(current)} L${x(current.length - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`;
  const ticks = [0, 0.5, 1].map((f) => Math.round(max * f));
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${w} ${height}`} className="h-auto w-full" role="img" aria-label="Net sales by day, this period and the previous period" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} stroke="var(--border, #e6e9f0)" strokeWidth={1} className="stroke-border" />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="fill-fg-subtle text-micro">{fmtK(t)}</text>
          </g>
        ))}
        <path d={area} fill="var(--s1-soft)" />
        <path d={line(previous)} fill="none" stroke="var(--dim)" strokeWidth={2} strokeDasharray="4 3" />
        <path d={line(current)} fill="none" stroke="var(--s1)" strokeWidth={2} />
        {labels.map((l, i) => (i % 2 === 0 || i === labels.length - 1 ? (
          <text key={l + i} x={x(i)} y={height - 6} textAnchor="middle" className="fill-fg-subtle text-micro">{l}</text>
        ) : null))}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={height - pad.b} className="stroke-border-strong" stroke="currentColor" strokeWidth={1} />}
        {current.map((_, i) => (
          <rect key={i} x={x(i) - (w / n) / 2} y={0} width={w / n} height={height} fill="transparent" onMouseEnter={() => setHover(i)} />
        ))}
      </svg>
      {hover != null && (
        <div className="pointer-events-none absolute top-1 rounded-md border border-border bg-surface-1 px-2 py-1 text-xs shadow-card" style={{ left: `${Math.min(80, (x(hover) / w) * 100)}%` }}>
          <div className="font-semibold text-fg">{labels[hover]}</div>
          <div className="num text-fg">This period {money0(current[hover])}</div>
          <div className="num text-fg-muted">Previous {money0(previous[hover] ?? 0)}</div>
        </div>
      )}
    </div>
  );
}

export function ColumnChart({ points, highlightMax = false, height = 170 }: { points: Point[]; highlightMax?: boolean; height?: number }) {
  const w = 520;
  const pad = { t: 8, b: 20 };
  const max = Math.max(1, ...points.map((p) => p.value));
  const peak = highlightMax ? points.reduce((best, p, i) => (p.value > (points[best]?.value ?? -1) ? i : best), 0) : -1;
  const bw = w / Math.max(points.length, 1);
  return (
    <svg viewBox={`0 0 ${w} ${height}`} className="h-auto w-full" role="img" aria-label="Column chart">
      {points.map((p, i) => {
        const h = (p.value / max) * (height - pad.t - pad.b);
        return (
          <g key={p.label + i}>
            <rect x={i * bw + bw * 0.18} y={height - pad.b - h} width={bw * 0.64} height={Math.max(h, 0)} rx={3} fill={i === peak ? 'var(--s2)' : 'var(--s1)'}>
              <title>{`${p.label}: ${money0(p.value)}${p.note ? ` · ${p.note}` : ''}`}</title>
            </rect>
            {(points.length <= 8 || i % 2 === 0) && (
              <text x={i * bw + bw / 2} y={height - 6} textAnchor="middle" className="fill-fg-subtle text-micro">{p.label}</text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Part-to-whole bar with a legend of shares. */
export function StackBar({ points }: { points: Point[] }) {
  const total = points.reduce((a, p) => a + p.value, 0);
  if (!total) return null;
  return (
    <div className="space-y-2">
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-surface-3">
        {points.map((p, i) => (
          <div key={p.label} style={{ width: `${(p.value / total) * 100}%`, background: SERIES[i % SERIES.length] }} title={`${p.label}: ${money0(p.value)} · ${Number(((p.value / total) * 100).toFixed(2))}%`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
        {points.map((p, i) => (
          <span key={p.label} className="inline-flex items-center gap-1.5">
            <i className="inline-block size-2.5 rounded-sm" style={{ background: SERIES[i % SERIES.length] }} aria-hidden />
            {p.label} <b className="num text-fg">{Number(((p.value / total) * 100).toFixed(2))}%</b>
          </span>
        ))}
      </div>
    </div>
  );
}

export function HBars({ points, ramp = false }: { points: Point[]; ramp?: boolean }) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <div className="space-y-1.5">
      {points.map((p, i) => (
        <div key={p.label + i} className="grid grid-cols-[minmax(0,9rem)_1fr_4.5rem] items-center gap-2 text-xs" title={`${p.label}: ${money0(p.value)}${p.note ? ` · ${p.note}` : ''}`}>
          <span className="truncate text-fg">{p.label}</span>
          <div className="h-2.5 overflow-hidden rounded-full bg-surface-3">
            <div className="h-full rounded-full" style={{ width: `${(p.value / max) * 100}%`, background: 'var(--s1)', opacity: ramp ? RAMP_OPACITY[Math.min(i, RAMP_OPACITY.length - 1)] : 1 }} />
          </div>
          <span className="num text-right text-fg">{fmtK(p.value)}</span>
        </div>
      ))}
    </div>
  );
}

export function PointsTable({ points, labelHeader, valueHeader = 'Amount', extra }: { points: Point[]; labelHeader: string; valueHeader?: string; extra?: string }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-fg-muted">
          <th className="py-1.5 font-semibold">{labelHeader}</th>
          {extra && <th className="py-1.5 font-semibold">{extra}</th>}
          <th className="py-1.5 text-right font-semibold">{valueHeader}</th>
        </tr>
      </thead>
      <tbody>
        {points.map((p, i) => (
          <tr key={p.label + i} className="border-t border-border">
            <td className="py-1.5 text-fg">{p.label}</td>
            {extra && <td className="py-1.5 text-fg-muted">{p.note ?? ''}</td>}
            <td className="num py-1.5 text-right text-fg">{money0(p.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Card with a Chart / Table switch. `table` renders the same numbers as rows. */
export function ChartCard({
  title,
  subtitle,
  actions,
  chart,
  table,
  empty,
  className = '',
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  chart: React.ReactNode;
  table?: React.ReactNode;
  empty?: React.ReactNode;
  className?: string;
}) {
  const [asTable, setAsTable] = useState(false);
  const id = useId();
  return (
    <Card
      className={className}
      padding="sm"
      title={title}
      subtitle={subtitle}
      actions={
        <>
          {table && !empty && (
            <button type="button" aria-pressed={asTable} aria-controls={id} onClick={() => setAsTable((v) => !v)} className="rounded-sm px-2 py-1 text-xs font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg">
              {asTable ? 'Chart' : 'Table'}
            </button>
          )}
          {actions}
        </>
      }
    >
      <div id={id}>{empty ?? (asTable && table ? table : chart)}</div>
    </Card>
  );
}
