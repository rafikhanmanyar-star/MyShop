import { usePrinterSlot } from './usePrinterSlot';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { EDITION, MODE, hasFeature } from '../../config/edition';
import { useAuth } from '../../context/AuthContext';
import { useShifts } from '../../context/ShiftsContext';
import { useShopTimezone } from '../../context/ShopTimezoneContext';
import { accountingApi, dataApi, shopApi } from '../../services/shopApi';
import { ageLabel } from '../../utils/backupAge';
import type { ServerHealth } from './useServerHealth';
import { calendarDayBoundsIso } from '../../utils/shopTimezone';
import SyncIssues from '../sync/SyncIssues';
import LegacyBrowserChanges from '../sync/LegacyBrowserChanges';

/**
 * Status bar — prototype v11 `.statusbar` (30 px): connection · Simple: "Today: N sales · Rs X"
 * (owner/accountant) · Network/Cloud: counter + "Shift #… open · name" · right: update chip, `?`.
 * Printer ("Printer: XP-80C ready") and "Last backup: …" slots stay hidden until WP-11 / WP-12
 * provide real data.
 */
export interface ConnectionState {
  ok: boolean | null;
  label: string;
}

export function connectionLabel(edition: typeof EDITION, health: ServerHealth, cloudOnline: boolean, cloudPending = 0): ConnectionState {
  if (edition === 'cloud') {
    return cloudOnline
      ? { ok: true, label: 'Online · synced' }
      : { ok: false, label: cloudPending > 0 ? `Offline · ${cloudPending} sales waiting to sync` : 'Offline' };
  }
  if (health === 'unknown') return { ok: null, label: 'Checking connection…' };
  if (edition === 'simple') return health === 'ok' ? { ok: true, label: 'Local service running' } : { ok: false, label: 'Service stopped' };
  // Shop Network: a counter names the Main PC it loads from (WP-05); the Main PC says it serves the counters.
  const onMain = MODE === 'network-main';
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  if (onMain) return health === 'ok' ? { ok: true, label: 'Main computer · serving counters' } : { ok: false, label: 'Service stopped' };
  return health === 'ok' ? { ok: true, label: host ? `Connected to Main PC (${host})` : 'Connected to Main PC' } : { ok: false, label: host ? `Main PC unreachable (${host})` : 'Main PC unreachable' };
}

/** Same short shift label the receipts print (first block of the shift id). */
export function shiftLabel(shift: { id: string; status: string } | null, cashierName: string | undefined): string {
  if (!shift || shift.status !== 'open') return 'Shift closed';
  return `Shift #${shift.id.split('-')[0].toUpperCase()} open${cashierName ? ` · ${cashierName}` : ''}`;
}

export function formatRs(amount: number): string {
  return `Rs ${Math.round(amount).toLocaleString('en-US')}`;
}

type UpdateState = { status: string; version?: string; percent?: number } | null;

function useUpdateStatus(): UpdateState {
  const [state, setState] = useState<UpdateState>(null);
  useEffect(() => window.electronAPI?.onUpdateStatus?.((p) => setState(p)), []);
  return state;
}

type TrendRow = { order_count?: number | string };

function useTodaySales(enabled: boolean): { count: number; total: number } | null {
  const { todayYmd, timezone } = useShopTimezone();
  const [today, setToday] = useState<{ count: number; total: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = async () => {
      const ymd = todayYmd();
      try {
        const [summary, trend] = await Promise.all([
          accountingApi.dailyReportSummary(ymd),
          (() => {
            const { start, end } = calendarDayBoundsIso(timezone, ymd);
            return accountingApi.getDailyTrend({ from: start, to: end }).catch(() => null);
          })(),
        ]);
        const rows: TrendRow[] = [...(Array.isArray(trend?.pos) ? trend.pos : []), ...(Array.isArray(trend?.mobile) ? trend.mobile : [])];
        // The range is exactly today's shop-day, so every returned row belongs to today.
        const count = rows.reduce((n, r) => n + (Number(r.order_count) || 0), 0);
        if (!cancelled) setToday({ count, total: Number(summary.netTotalSales) || 0 });
      } catch {
        if (!cancelled) setToday(null);
      }
    };
    void load();
    const id = window.setInterval(load, 60_000);
    const onSale = () => void load();
    window.addEventListener('shop:realtime', onSale);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener('shop:realtime', onSale);
    };
  }, [enabled, todayYmd, timezone]);
  return today;
}

function useTerminalName(terminalId: string | null): string | null {
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!terminalId || names[terminalId]) return;
    shopApi
      .getTerminals()
      .then((list) => setNames(Object.fromEntries((list ?? []).map((t: { id: string; name: string }) => [t.id, t.name]))))
      .catch(() => undefined);
  }, [terminalId, names]);
  return terminalId ? names[terminalId] ?? null : null;
}

/** WP-12: the newest verified backup, for the owner and accountant on the database PC (refreshed every 5 minutes). */
function useLastBackup(enabled: boolean): { label: string; tone: 'ok' | 'warn' | 'bad' } | null {
  const [v, setV] = useState<{ label: string; tone: 'ok' | 'warn' | 'bad' } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () =>
      dataApi.backups
        .status()
        .then((st) => alive && setV({ label: st.ageHours == null ? 'No backup yet' : `Last backup: ${ageLabel(st.ageHours)}${st.last?.kind?' · '+st.last.kind:''}`, tone: st.state === 'ok' ? 'ok' : st.state === 'warn' ? 'warn' : 'bad' }))
        .catch(() => alive && setV(null));
    void load();
    window.addEventListener('myshop:backup-updated',load);
    const id = window.setInterval(load, 5 * 60_000);
    return () => { alive = false; window.removeEventListener('myshop:backup-updated',load); window.clearInterval(id); };
  }, [enabled]);
  return v;
}

export default function StatusBar({ connection, onShortcuts }: { connection: ConnectionState; onShortcuts: () => void }) {
  const { user } = useAuth();
  const { currentShift, currentTerminalId } = useShifts();
  const isBackOffice = user?.role === 'admin' || user?.role === 'accountant';
  const showToday = EDITION === 'simple' && isBackOffice;
  const today = useTodaySales(showToday);
  const terminal = useTerminalName(currentShift?.terminal_id ?? currentTerminalId);
  const update = useUpdateStatus();
  const lastBackup = useLastBackup(EDITION !== 'cloud' && isBackOffice);
  const printer = usePrinterSlot(user?.role === 'admin' || user?.role === 'pos_cashier');
  const dot = connection.ok == null ? 'bg-fg-decor' : connection.ok ? 'bg-success' : 'bg-danger';

  return (
    <footer aria-label="Status" className="flex h-[30px] shrink-0 items-center gap-[18px] border-t border-border bg-surface-1 px-3.5 text-caption text-fg-muted">
      <span className="flex items-center" role="status" aria-live="polite">
        <i aria-hidden className={`mr-1.5 inline-block size-2 rounded-full ${dot}`} />
        {connection.label}
      </span>
      {showToday && today && (
        <span>
          Today: {today.count} {today.count === 1 ? 'sale' : 'sales'} · {formatRs(today.total)}
        </span>
      )}
      {lastBackup && (
        <Link to="/settings/backup" className={lastBackup.tone === 'ok' ? 'hover:text-fg' : lastBackup.tone === 'warn' ? 'font-semibold text-warning' : 'font-semibold text-danger'}>
          {lastBackup.label}
        </Link>
      )}
      {printer && (
        <Link to="/settings/printers" title={printer.title} className={printer.tone === 'ok' ? 'hover:text-fg' : printer.tone === 'warn' ? 'font-semibold text-warning' : 'font-semibold text-danger'} data-testid="printer-slot">
          {printer.label}
        </Link>
      )}
      {hasFeature('shifts') && terminal && <span>{terminal}</span>}
      {hasFeature('shifts') && <span>{shiftLabel(currentShift, currentShift?.status === 'open' ? user?.name : undefined)}</span>}
      <div className="ml-auto flex items-center gap-3.5">
        {hasFeature('legacyBrowserChanges') ? <LegacyBrowserChanges /> : <SyncIssues />}
        {update?.status === 'available' && (
          <Link to="/settings/about" className="rounded-[6px] bg-info-soft px-2 py-0.5 text-tiny font-semibold text-info">
            Update {update.version ?? ''} available
          </Link>
        )}
        {update?.status === 'downloading' && <span>Downloading update {Math.round(update.percent ?? 0)}%</span>}
        {update?.status === 'downloaded' && (
          <button type="button" onClick={() => window.electronAPI?.quitAndInstall?.()} className="rounded-sm bg-brand px-2 py-px text-tiny font-semibold text-brand-fg shadow-brand">
            Update ready · Restart
          </button>
        )}
        <button type="button" onClick={onShortcuts} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" className="text-caption text-fg-muted hover:text-fg">
          ?
        </button>
      </div>
    </footer>
  );
}
