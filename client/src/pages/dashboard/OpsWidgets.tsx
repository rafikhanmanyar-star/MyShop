/**
 * Counters & shifts, recent activity, system health, stores today (prototype counters / activity /
 * health / stores). Counters never render in Simple; stores only in Cloud.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../components/ui/Badge';
import Card from '../../components/ui/Card';
import EmptyState from '../../components/ui/EmptyState';
import { HBars } from './charts';
import { Unavailable } from './Unavailable';
import type { DashboardData } from './useDashboardData';
import { money0, num } from './periods';

const linkBtn = 'rounded-sm px-2 py-1 text-xs font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg';
const th = 'px-3 py-2 text-left text-xs font-semibold text-fg-muted';
const thr = `${th} !text-right`;
const td = 'px-3 py-2 text-sm text-fg';
const tdr = `${td} num text-right`;
const time = (v: string | null | undefined) =>
  v ? new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—';
const skeleton = <div className="m-4 h-24 animate-pulse rounded-md bg-surface-3" aria-label="Loading" />;

export function CountersTable({ data, showCash, manageTo }: { data: DashboardData; showCash: boolean; manageTo: string }) {
  const rows = data.counters;
  return (
    <Card className="xl:col-span-6" padding="none" title="Counters & shifts" subtitle="shifts open now" actions={<><Link to="/shifts" className={linkBtn}>Shifts</Link><Link to={manageTo} className={linkBtn}>Manage</Link></>}>
      {rows == null ? (
        skeleton
      ) : rows.length === 0 ? (
        <EmptyState title="No shift is open." className="!p-4" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-surface-2">
              <tr>
                <th className={th}>Counter</th><th className={th}>Cashier</th><th className={th}>Opened</th>
                {showCash && <><th className={thr}>Receipts</th><th className={thr}>Sales</th><th className={thr}>Cash expected</th></>}
                <th className={th}>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-border">
                  <td className={td}>{r.store ? `${r.store} · ` : ''}{r.counter}</td>
                  <td className={td}>{r.cashier}</td>
                  <td className={td}>{time(r.openedAt)}</td>
                  {showCash && (
                    <>
                      <td className={tdr}>{r.receipts ?? '—'}</td>
                      <td className={tdr}>{r.sales == null ? '—' : money0(r.sales)}</td>
                      <td className={tdr}>{r.expectedCash == null ? '—' : money0(r.expectedCash)}</td>
                    </>
                  )}
                  <td className={td}><Badge tone="ok">Open</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-3 py-2">
            <Unavailable owner="WP-05">Not available yet: counter online / offline status on the dashboard</Unavailable>
          </div>
        </div>
      )}
    </Card>
  );
}

export function RecentActivity({ data, wide = false }: { data: DashboardData; wide?: boolean }) {
  const rows = data.activity;
  return (
    <Card className={wide ? 'xl:col-span-12' : 'xl:col-span-6'} padding="none" title="Recent activity" subtitle="latest sales, live" actions={<Link to="/sales-returns" className={linkBtn}>Sales & Returns</Link>}>
      {rows == null ? (
        skeleton
      ) : rows.length === 0 ? (
        <EmptyState title="No sales yet." className="!p-4" />
      ) : (
        <table className="w-full">
          <tbody>
            {rows.map((t, i) => (
              <tr key={String(t.id ?? t.reference ?? i)} className="border-t border-border first:border-t-0">
                <td className="num w-16 px-3 py-2 text-xs text-fg-subtle">{time(t.created_at)}</td>
                <td className={td}>
                  {t.source || 'Sale'} {t.reference ? <b>#{t.reference}</b> : null}
                  {t.payment_method ? <span className="text-fg-muted"> · {t.payment_method}</span> : null}
                </td>
                <td className={tdr}>{money0(num(t.amount))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

export function SystemHealth({ data, offline }: { data: DashboardData; offline: boolean }) {
  const b = data.backup;
  const h = data.health;
  const version = h?.appVersion || (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '');
  const tone = (s?: string) => (s === 'ok' ? 'ok' : s === 'warn' ? 'warn' : 'bad') as 'ok' | 'warn' | 'bad';
  return (
    <Card className="xl:col-span-4" padding="sm" title="System health" actions={<Link to={offline ? '/settings/backup' : '/settings/about'} className={linkBtn}>Open</Link>}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        {offline && (
          <>
            <dt className="text-fg-muted">Backup</dt>
            <dd>
              {b ? (
                <><Badge tone={tone(b.state)}>{b.state === 'none' ? 'none yet' : b.state === 'ok' ? 'OK' : b.state === 'warn' ? 'due' : 'too old'}</Badge> <span className="num">{b.last ? time(b.last.createdAt) : ''}</span></>
              ) : '—'}
            </dd>
            <dt className="text-fg-muted">Second copy</dt>
            <dd>{b ? (b.settings?.secondFolder ? <Badge tone={b.secondFolderPresent === false ? 'warn' : 'ok'}>{b.secondFolderPresent === false ? 'missing' : 'present'}</Badge> : <span className="text-fg-muted">not set</span>) : '—'}</dd>
          </>
        )}
        {!offline && (
          <>
            <dt className="text-fg-muted">Backups</dt>
            <dd className="text-fg-muted">managed by the cloud</dd>
          </>
        )}
        <dt className="text-fg-muted">Database</dt>
        <dd>{h ? <Badge tone={h.database === 'connected' ? 'ok' : 'bad'}>{h.database === 'connected' ? 'healthy' : h.database || 'unknown'}</Badge> : <Badge tone="muted">not reachable</Badge>}</dd>
        <dt className="text-fg-muted">Version</dt>
        <dd className="num">{version || '—'}</dd>
      </dl>
      <div className="mt-3">
        <Unavailable owner="WP-18">Not available yet: printers, database size and free disk space</Unavailable>
      </div>
    </Card>
  );
}

export function StoresToday({ data }: { data: DashboardData }) {
  const s = data.stores;
  return (
    <Card className="xl:col-span-12" padding="sm" title="Stores" subtitle="sales in this period" actions={<Link to="/multi-store" className={linkBtn}>Stores</Link>}>
      {s == null ? (
        <div className="h-20 animate-pulse rounded-md bg-surface-3" aria-label="Loading" />
      ) : s.length === 0 ? (
        <EmptyState title="No store sales in this period." className="!p-3" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <HBars points={s} />
          <table className="w-full">
            <thead className="bg-surface-2"><tr><th className={th}>Store</th><th className={thr}>Sales</th></tr></thead>
            <tbody>
              {s.map((r) => (
                <tr key={r.label} className="border-t border-border"><td className={td}><b>{r.label}</b></td><td className={tdr}>{money0(r.value)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-2">
        <Unavailable owner="WP-18">Not available yet: per-store change vs last week, receipts, margin, online orders, khata due and low stock</Unavailable>
      </div>
    </Card>
  );
}
