/**
 * "Needs attention", low & out of stock, overdue khata (prototype alerts / low / overdue).
 */
import React from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../components/ui/Badge';
import Card from '../../components/ui/Card';
import EmptyState from '../../components/ui/EmptyState';
import { useToast } from '../../components/ui/Toast';
import { Unavailable } from './Unavailable';
import type { DashboardData } from './useDashboardData';
import { money0, num } from './periods';

const linkBtn = 'rounded-sm px-2 py-1 text-xs font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg';
const th = 'px-3 py-2 text-left text-xs font-semibold text-fg-muted';
const thr = `${th} !text-right`;
const td = 'px-3 py-2 text-sm text-fg';
const tdr = `${td} num text-right`;

type Level = 'crit' | 'warn' | 'good';
interface Alert { level: Level; text: string; to?: string }

export function buildAlerts(data: DashboardData, opts: { owner: boolean; offline: boolean; orders: boolean }): Alert[] {
  const out: Alert[] = [];
  const s = data.stats;
  if (s.outOfStockItems > 0) out.push({ level: 'crit', text: `${s.outOfStockItems} ${s.outOfStockItems === 1 ? 'item is' : 'items are'} out of stock`, to: opts.owner ? '/inventory' : undefined });
  if (s.lowStockItems > 0) out.push({ level: 'warn', text: `${s.lowStockItems} ${s.lowStockItems === 1 ? 'item is' : 'items are'} below the reorder level`, to: opts.owner ? '/inventory' : undefined });
  if (data.khata && data.khata.overdueCount > 0) {
    out.push({ level: 'warn', text: `${data.khata.overdueCount} khata ${data.khata.overdueCount === 1 ? 'customer' : 'customers'} overdue > 30 days (${money0(data.khata.overdue)})`, to: '/khata' });
  }
  const ap = data.payables?.summary;
  const overdueAp = ap ? num(ap.days30) + num(ap.days60) + num(ap.days90Plus) : 0;
  if (overdueAp > 0) out.push({ level: 'warn', text: `Supplier bills overdue: ${money0(overdueAp)}`, to: '/procurement?bills=overdue' });
  if (opts.orders && s.mobileOrdersPending > 0) out.push({ level: 'warn', text: `${s.mobileOrdersPending} online ${s.mobileOrdersPending === 1 ? 'order is' : 'orders are'} waiting`, to: '/order-center' });
  if (data.health && data.health.database && data.health.database !== 'connected') {
    out.push({ level: 'crit', text: `Database: ${data.health.database}` });
  }
  if (opts.offline && data.backup) {
    const b = data.backup;
    const when = b.last ? new Date(b.last.createdAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;
    if (b.state === 'none') out.push({ level: 'crit', text: 'No backup has been made yet', to: '/settings/backup' });
    else if (b.state === 'bad') out.push({ level: 'crit', text: `Last backup is too old (${when})`, to: '/settings/backup' });
    else if (b.state === 'warn') out.push({ level: 'warn', text: `Last backup ${when} — due again`, to: '/settings/backup' });
    if (b.secondCopyWarning) out.push({ level: 'warn', text: b.secondCopyWarning, to: '/settings/backup' });
    if (b.state === 'ok') out.push({ level: 'good', text: `Backup made ${when}`, to: '/settings/backup' });
  }
  return out;
}

const dot: Record<Level, string> = { crit: 'bg-danger text-white dark:text-bg', warn: 'bg-warning text-white dark:text-bg', good: 'bg-success text-white dark:text-bg' };

export function NeedsAttention({ data, owner, offline, orders }: { data: DashboardData; owner: boolean; offline: boolean; orders: boolean }) {
  const alerts = buildAlerts(data, { owner, offline, orders });
  const count = alerts.filter((a) => a.level !== 'good').length;
  return (
    <Card className="xl:col-span-4" padding="none" title={<span className="inline-flex items-center gap-2">Needs attention {count > 0 && <Badge tone="warn">{count}</Badge>}</span>}>
      <ul className="divide-y divide-border" aria-label="Needs attention">
        {alerts.length === 0 && <li className="px-4 py-3 text-sm text-fg-muted">Nothing needs attention.</li>}
        {alerts.map((a, i) => (
          <li key={i} className="flex items-center gap-3 px-4 py-2.5 text-sm">
            <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-full text-tiny font-bold ${dot[a.level]}`}>{a.level === 'good' ? '✓' : '!'}</span>
            <span className="min-w-0 flex-1 text-fg">{a.text}</span>
            {a.to && <Link to={a.to} className={linkBtn}>Open</Link>}
          </li>
        ))}
        <li className="px-4 py-2.5">
          <Unavailable owner="WP-16">Not available yet: expense categories over budget and expenses waiting for approval</Unavailable>
        </li>
      </ul>
    </Card>
  );
}

export function LowStockTable({ data, owner }: { data: DashboardData; owner: boolean }) {
  const rows = data.lowStock;
  const fallback = rows == null || rows.length === 0 ? data.stats.lowStockItems : 0;
  return (
    <Card
      className="xl:col-span-6"
      padding="none"
      title="Low & out of stock"
      actions={
        owner && (
          <>
            <Link to="/inventory" className={linkBtn}>Inventory</Link>
            <Link to="/procurement" className="rounded-sm bg-brand px-2.5 py-[5px] text-xs font-semibold text-brand-fg hover:bg-brand-hover">Purchases</Link>
          </>
        )
      }
    >
      {rows == null ? (
        <EmptyState title="Stock detail unavailable" className="!p-4" />
      ) : rows.length === 0 ? (
        <EmptyState title={fallback ? `${fallback} items are low on stock.` : 'Nothing is running low.'} className="!p-4" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-surface-2">
              <tr><th className={th}>Item</th><th className={thr}>On hand</th><th className={thr}>Reorder at</th><th className={thr}>Gap</th><th className={thr}>Sold / 7 d</th><th className={thr}>Days left</th></tr>
            </thead>
            <tbody>
              {rows.slice(0, 8).map((r) => (
                <tr key={r.key} className="border-t border-border">
                  <td className={td}><b>{r.name}</b>{r.warehouse && <span className="ml-1 text-xs text-fg-subtle">{r.warehouse}</span>}</td>
                  <td className={tdr}>{r.onHand ?? '—'}</td>
                  <td className={tdr}>{r.reorder ?? '—'}</td><td className={tdr}>{r.gap ?? '—'}</td>
                  <td className={tdr}>{r.sold7 ?? '—'}</td>
                  <td className={`${td} text-right`}>
                    {r.daysLeft == null ? <span className="text-fg-subtle">—</span> : <Badge tone={r.daysLeft < 1 ? 'bad' : 'warn'}>{r.daysLeft} d</Badge>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function OverdueKhata({ data }: { data: DashboardData }) {
  const toast = useToast();
  const rows = data.khata?.overdueRows;
  const remind = async (customer: string, balance: number) => {
    const text = `Dear ${customer}, a reminder that ${money0(balance)} is due on your khata. Thank you.`;
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Reminder copied — paste it into WhatsApp or SMS');
    } catch {
      toast.info(text);
    }
  };
  return (
    <Card className="xl:col-span-6" padding="none" title="Overdue khata" subtitle="oldest unpaid entry more than 30 days ago" actions={<Link to="/khata" className={linkBtn}>All customers</Link>}>
      {rows == null ? (
        <div className="m-4 h-24 animate-pulse rounded-md bg-surface-3" aria-label="Loading" />
      ) : rows.length === 0 ? (
        <EmptyState title="No khata is overdue." className="!p-4" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-surface-2">
              <tr><th className={th}>Customer</th><th className={thr}>Balance</th><th className={thr}>Oldest</th><th className={th}><span className="sr-only">Remind</span></th></tr>
            </thead>
            <tbody>
              {rows.slice(0, 8).map((r) => (
                <tr key={r.customer} className="border-t border-border">
                  <td className={td}><b>{r.customer}</b></td>
                  <td className={tdr}>{money0(r.balance)}</td>
                  <td className={`${td} text-right`}><Badge tone="bad">{r.days} d</Badge></td>
                  <td className={`${td} text-right`}>
                    <button type="button" onClick={() => void remind(r.customer, r.balance)} className="rounded-sm border border-border-strong bg-surface-1 px-2.5 py-[5px] text-xs font-semibold text-fg hover:bg-surface-2">Remind</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
