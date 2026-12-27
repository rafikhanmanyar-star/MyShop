/**
 * WP-21 Day Summary (Simple; prototype PAGES.day). One day = one shift on the shop's counter.
 * - The day never opens by itself. The owner or an allowed cashier confirms the opening cash, prefilled with the last
 *   counted close (less cash taken out after it); a different amount needs a reason.
 * - "Close Business Day": the close is recorded first (its Z is final); then the Daily Closing Report print and the backup run as
 *   separate steps, each shown as done or failed with its reason and a retry. A failure is never shown as done.
 */
import {getSetupStatus} from '../../../config/edition';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CodDifferences from '../../../pages/approvals/CodDifferences';
import { useAuth } from '../../../context/AuthContext';
import { useShifts } from '../../../context/ShiftsContext';
import { dayApi, shopApi, type DayCurrent, type DayMoveKind, type DaySummaryEntry, type ShopDay } from '../../../services/shopApi';
import { fmtMoney } from '../../corrections/correctionText';
import { useSaveBlocked } from '../../shell/reachability';
import PageLayout from '../../ui/PageLayout';
import Button from '../../ui/Button';
import Card from '../../ui/Card';
import Chip from '../../ui/Chip';
import KpiTile from '../../ui/KpiTile';
import Modal from '../../ui/Modal';
import MoneyInput from '../../ui/MoneyInput';
import Badge from '../../ui/Badge';
import ExpenseFormModal from '../expenses/ExpenseFormModal';
import { cashDifference, printZSlip, zSlipHtml, type PrintOutcome } from './zSlip';

const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
};
const label = (ymd: string) => new Date(`${ymd}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const errText = (e: any) => String(e?.error || e?.message || 'Something went wrong.');
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));

type StepState = { state: 'idle' | 'running' | 'ok' | 'failed' | 'confirm'; detail?: string | null };

/** How a cash move after closing reads (WP-21-D5). */
const moveLabel = (t: DaySummaryEntry['transfersAfterClose'][number]) =>
  t.kind === 'to_safe' ? 'Drawer → safe' : t.kind === 'from_safe' ? 'Safe → drawer' : `Deposited from the ${t.source === 'safe' ? 'safe' : 'drawer'} into ${t.bankName || 'the bank'}`;

export default function DaySummaryPage() {
  const { user, tenant } = useAuth();
  const { refreshCurrentShift } = useShifts();
  const dayChanged = () => { void refreshCurrentShift().catch(() => undefined); window.dispatchEvent(new Event("myshop:day-changed")); };
  const blockedTitle = useSaveBlocked() ?? undefined;
  const saveBlocked = !!blockedTitle;
  const [cur, setCur] = useState<DayCurrent | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [summary, setSummary] = useState<{ date: string; today: string; days: DaySummaryEntry[]; unreported?: {count:number;total:number}; cashInSafe?: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expenseOpen, setExpenseOpen] = useState(false);

  // Open day form
  const [opening, setOpening] = useState('');
  const [openReason, setOpenReason] = useState('');
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening_, setOpeningBusy] = useState(false);

  // Close dialog
  const [closeOpen, setCloseOpen] = useState(false);
  // Correct a closed day's count (owner): the day stays closed and its Z unchanged.
  const [fixDay, setFixDay] = useState<ShopDay | null>(null);
  const [fixCount, setFixCount] = useState('');
  const [fixReason, setFixReason] = useState('');
  const [fixError, setFixError] = useState<string | null>(null);
  const [fixing, setFixing] = useState(false);
  async function submitFix(e: React.FormEvent) {
    e.preventDefault();
    if (!fixDay) return;
    const n = num(fixCount);
    if (!Number.isFinite(n) || n < 0) return setFixError('Enter the correct counted cash.');
    if (fixReason.trim().length < 5) return setFixError('Say why the count was wrong (at least 5 characters).');
    setFixing(true);
    setFixError(null);
    try {
      await dayApi.correctCount(fixDay.id, { countedCash: n, reason: fixReason.trim() });
      setFixDay(null);
      dayChanged();
      await load();
    } catch (err: any) {
      setFixError(errText(err));
    } finally {
      setFixing(false);
    }
  }
  // Move cash after closing (owner, WP-21-D5): drawer → safe, safe → drawer, or a bank deposit; each posts its journal.
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveKind, setMoveKind] = useState<DayMoveKind>('to_safe');
  const [moveFrom, setMoveFrom] = useState<'drawer' | 'safe'>('safe');
  const [moveBank, setMoveBank] = useState('');
  const [moveAmount, setMoveAmount] = useState('');
  const [moveNote, setMoveNote] = useState('');
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [banks, setBanks] = useState<{ id: string; name: string; account_type?: string }[]>([]);
  function openMove() {
    setMoveKind('to_safe'); setMoveFrom('safe'); setMoveBank(''); setMoveAmount(''); setMoveNote(''); setMoveError(null); setMoveOpen(true);
    void shopApi.getBankAccounts(true).then((r: any) => setBanks((Array.isArray(r) ? r : r?.data ?? []).filter((b: any) => b.account_type !== 'Cash'))).catch(() => setBanks([]));
  }
  async function submitMove(e: React.FormEvent) {
    e.preventDefault();
    const n = num(moveAmount);
    if (!Number.isFinite(n) || n <= 0) return setMoveError('Enter the amount moved.');
    if (moveKind === 'deposit' && !moveBank) return setMoveError('Choose the bank or wallet account it was deposited into.');
    if (moveNote.trim().length < 5) return setMoveError('Say where the cash went (at least 5 characters).');
    setMoving(true);
    setMoveError(null);
    try {
      await dayApi.transfer({ amount: n, kind: moveKind, ...(moveKind === 'deposit' ? { from: moveFrom, bankAccountId: moveBank } : {}), note: moveNote.trim() });
      setMoveOpen(false);
      dayChanged();
      await load();
    } catch (err: any) {
      setMoveError(errText(err));
    } finally {
      setMoving(false);
    }
  }
  const [counted, setCounted] = useState('');
  const [varReason, setVarReason] = useState('');
  const [wantPrint, setWantPrint] = useState(true);
  const [wantBackup, setWantBackup] = useState(true);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [closedDay, setClosedDay] = useState<ShopDay | null>(null);
  const [printDay,setPrintDay]=useState('');
  const [printStep, setPrintStep] = useState<StepState>({ state: 'idle' });
  const [backupStep, setBackupStep] = useState<StepState>({ state: 'idle' });

  const revision = useRef(0);
  const load = useCallback(async () => {
    const current = ++revision.current;
    try {
      const c = await dayApi.current();
      if (current !== revision.current) return;
      // Prefill with the suggestion at once (never over what the person already typed).
      if (!c.day && c.suggestion) setOpening((prev) => (prev === '' ? c.suggestion!.amount.toFixed(2) : prev));
      setCur(c);
      const s = await dayApi.summary(date ?? undefined);
      if (current !== revision.current) return;
      setSummary(s);
      setLoadError(null);
    } catch (e) {
      if (current === revision.current) setLoadError(errText(e));
    }
  }, [date]);
  useEffect(() => { void load(); }, [date]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const on = () => void load();
    window.addEventListener('shop:realtime', on);
    window.addEventListener('app:reconnected', on);
    return () => {window.removeEventListener('shop:realtime', on);window.removeEventListener('app:reconnected', on);};
  }, [load]);

  const today = cur?.today ?? summary?.today ?? new Date().toISOString().slice(0, 10);
  const shown = date ?? today;
  // A date can hold more than one day (a day opened again after a close): the person picks which one to see.
  const [pickedDayId, setPickedDayId] = useState<string | null>(null);
  const entry = summary?.date === shown
    ? summary.days.find((d) => d.day.id === pickedDayId) ?? summary.days[summary.days.length - 1] ?? null
    : null;
  const openDay = cur?.day ?? null;
  const stats = entry?.stats;
  const activeEntry = !!openDay && openDay.id === entry?.day.id && entry.day.status === 'open' && !loadError && stats != null;
  const viewOpen = () => {
    if (!openDay) return;
    setPickedDayId(openDay.id);
    setDate(openDay.businessDate ?? today);
  };
  const suggestion = cur?.suggestion ?? null;
  const openingNum = num(opening);
  const differs = suggestion != null && Number.isFinite(openingNum) && Math.abs(openingNum - suggestion.amount) >= 0.005;

  const expected = openDay && entry?.day.id === openDay.id ? Number(stats?.expectedCash ?? 0) : null;
  const countedNum = num(counted);
  const variance = expected != null && Number.isFinite(countedNum) ? Math.round((countedNum - expected) * 100) / 100 : null;

  async function submitOpen(e: React.FormEvent) {
    e.preventDefault();
    setOpenError(null);
    if (!Number.isFinite(openingNum) || openingNum < 0) return setOpenError('Enter the cash in the drawer now (0 or more).');
    if (differs && openReason.trim().length < 5) return setOpenError(`Say why the drawer has ${fmtMoney(openingNum)} instead of the suggested ${fmtMoney(suggestion!.amount)}.`);
    setOpeningBusy(true);
    try {
      await dayApi.open({ openingCash: openingNum, ...(openReason.trim() ? { reason: openReason.trim() } : {}) });
      setOpenReason('');
      dayChanged();
      setDate(null);
      await load();
    } catch (err: any) {
      setOpenError(errText(err));
      if (err?.code === 'DAY_ALREADY_OPEN') await load();
    } finally {
      setOpeningBusy(false);
    }
  }

  async function runPrint(day: ShopDay) {
    const dayId = day.id;
    setPrintDay(dayId);
    setPrintStep({ state: 'running' });
    let outcome: PrintOutcome;
    try {
      // Printed from the stored Z only, as it was closed.
      const z = await dayApi.z(dayId);
      const settings = await shopApi.getPosSettings().catch(() => null);
      const render=(snapshot:unknown)=>zSlipHtml(getSetupStatus()?.shopName || tenant?.company_name || '',day,snapshot);
      const html=render(z);
      if(render(await dayApi.z(dayId))!==html)throw Error('Saved closing changed. Open it again.');
      outcome = await printZSlip(html,settings?.default_printer_name);
    } catch (e) {
      outcome = { ok: false, reason: errText(e) };
    }
    if (outcome.needsConfirm) {
      sessionStorage.setItem('closing-print:'+dayId,'pending');
      setPrintStep({ state: 'confirm' });
      return;
    }
    await recordPrint(dayId, outcome.ok, outcome.ok ? (outcome.printer ? `Sent to ${outcome.printer}` : null) : outcome.reason);
  }
  async function recordPrint(dayId: string, ok: boolean, detail: string | null) {
    try {
      setPrintStep({state:'running'});
      await dayApi.recordPrint(dayId, ok, detail);
      sessionStorage.removeItem('closing-print:'+dayId);
      await load();
      setPrintStep({ state: ok ? 'ok' : 'failed', detail });
    } catch (e) {
      // The print outcome itself could not be saved: say so rather than claim anything.
      setPrintStep({ state: 'failed', detail: `${detail ?? ''} (outcome not saved: ${errText(e)})`.trim() });
    }
  }
  async function runBackup(dayId: string) {
    setBackupStep({ state: 'running' });
    try {
      const r = await dayApi.backup(dayId);
      window.dispatchEvent(new Event('myshop:backup-updated'));
      await load();
      setBackupStep({ state: r.ok ? 'ok' : 'failed', detail: r.detail });
    } catch (e) {
      setBackupStep({ state: 'failed', detail: errText(e) });
    }
  }

  async function submitClose(e: React.FormEvent) {
    e.preventDefault();
    if (!openDay || !activeEntry) return setCloseError('Select the current open session before closing.');
    setCloseError(null);
    if (!Number.isFinite(countedNum) || countedNum < 0) return setCloseError('Enter the cash counted in the drawer.');
    if (variance != null && Math.abs(variance) >= 0.01 && varReason.trim().length < 3) return setCloseError('The count differs from the expected cash: say why.');
    setClosing(true);
    try {
      const r = await dayApi.close({ dayId: openDay.id, countedCash: countedNum, ...(varReason.trim() ? { varianceReason: varReason.trim() } : {}) });
      setClosedDay(r.day);
      dayChanged();
      setPrintDay(r.day.id);
      setPrintStep({ state: wantPrint ? 'running' : 'idle' });
      setBackupStep({ state: wantBackup ? 'running' : 'idle' });
      await load();
      if (wantPrint) await runPrint(r.day);
      if (wantBackup) await runBackup(r.day.id);
      await load();
    } catch (err: any) {
      setCloseError(errText(err));
      if (err?.code === 'DAY_ALREADY_CLOSED') await load();
    } finally {
      setClosing(false);
    }
  }

  function closeDialog() {
    setCloseOpen(false);
    setClosedDay(null);
    setCounted('');
    setVarReason('');
    setCloseError(null);
    setPrintStep({ state: 'idle' });
    setBackupStep({ state: 'idle' });
  }

  const chips = (
    <>
      <Chip selected={shown === today} onToggle={() => setDate(null)}>Today · {label(today)}</Chip>
      <Chip selected={shown === addDays(today, -1)} onToggle={() => setDate(addDays(today, -1))}>Yesterday</Chip>
      <label className="inline-flex items-center gap-2 text-sm text-fg-muted">
        Pick date
        <input type="date" className="input h-8 px-2 text-sm" max={today} value={shown} onChange={(e) => setDate(e.target.value || null)} aria-label="Pick date" />
      </label>
    </>
  );

  const actions = (
    <>
      {openDay && <Button variant="secondary" onClick={() => setExpenseOpen(true)} disabled={saveBlocked || !activeEntry} title={activeEntry ? blockedTitle || undefined : 'Select the current open session'}>− Cash out (expense)</Button>}
      {openDay && cur?.canControl && (
        <Button variant="primary" onClick={() => setCloseOpen(true)} disabled={saveBlocked || !activeEntry} title={activeEntry ? blockedTitle || undefined : 'Select the current open session'}>Close Business Day</Button>
      )}
    </>
  );

  return (
    <PageLayout subtitle="What was sold, what cash should be in the drawer, khata given and received, cash taken out." actions={actions} filters={chips}>
      {user?.role==='admin'&&<CodDifferences compact key={user.id}/>} 
      {loadError && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{loadError}</div>}

      {openDay && !activeEntry && !cur?.missedClose && !loadError && <button type="button" className="rounded-lg border border-brand px-3 py-2 font-semibold text-brand" onClick={viewOpen}>View open session · {openDay?.businessDate}</button>}
      {cur?.missedClose && openDay && (
        <div role="alert" className="rounded-md border border-warning bg-warning-soft px-3 py-1 text-xs text-warning" data-testid="missed-close">
          Session still open. Calendar totals and drawer cash cover different periods.{' '}
          <button type="button" className="rounded-lg border border-brand px-3 py-2 font-semibold text-brand" onClick={viewOpen}>View open session · {openDay?.businessDate}</button>
        </div>
      )}

      {!openDay && cur && (
        <Card title="The day is not open" subtitle="Nothing is sold for cash until the day is opened. It never opens by itself." data-testid="open-day">
          {cur.openShifts.length > 0 ? (
            <p className="text-sm text-warning">A shift from before Day Summary is still open ({cur.openShifts.map((s) => s.cashierName || 'cashier').join(', ')}). <Link to="/shifts" className="underline">Close it on Shifts</Link> first.</p>
          ) : cur.canControl ? (
            <form onSubmit={submitOpen} className="grid max-w-md gap-3">
              <MoneyInput label="Cash in the drawer now" value={opening} onValueChange={setOpening} autoFocus />
              <p className="text-xs text-fg-muted">
                {suggestion
                  ? <>Suggested {fmtMoney(suggestion.amount)}: counted {fmtMoney(suggestion.counted)} at the close of {suggestion.fromDate ? label(suggestion.fromDate) : 'the last day'}{suggestion.takenOut ? `, less ${fmtMoney(suggestion.takenOut)} taken out after closing` : ''}{suggestion.putBack ? `, plus ${fmtMoney(suggestion.putBack)} put back` : ''}. Count the drawer and confirm or correct it.</>
                  : 'First day: count the drawer and enter what is in it.'}
              </p>
              {differs && (
                <label className="grid gap-1 text-sm">
                  <span className="font-medium">Why is it different from the suggestion? (required)</span>
                  <textarea className="input min-h-16" value={openReason} onChange={(e) => setOpenReason(e.target.value)} />
                </label>
              )}
              {openError && <p role="alert" className="text-sm text-danger">{openError}</p>}
              <div><Button type="submit" variant="primary" loading={opening_} disabled={saveBlocked} title={saveBlocked ? blockedTitle : undefined}>Open the day</Button></div>
            </form>
          ) : (
            <p className="text-sm text-fg-muted">Ask the owner (or a cashier allowed to) to open the day.</p>
          )}
        </Card>
      )}

      {summary?.unreported && <p role="status">Hybrid invoices posted after closing for {summary.date} · {summary.unreported.count} · {fmtMoney(summary.unreported.total)}. See Sales &amp; Returns. Saved closing reports remain unchanged.</p>}
      {summary && summary.date === shown && summary.days.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="day-picker" role="group" aria-label="Days on this date">
          <span className="text-fg-muted">{summary.days.length} sessions on {summary.date}:</span>
          {summary.days.map((d, i) => (
            <Chip key={d.day.id} selected={entry?.day.id === d.day.id} onToggle={() => setPickedDayId(d.day.id)}>
              Day {i + 1} · {d.day.status === 'open' ? 'open' : 'closed'} · {new Date(d.day.openedAt).toLocaleString()} {d.day.closedAt ? '→ '+new Date(d.day.closedAt).toLocaleString() : '· active'}
            </Chip>
          ))}
        </div>
      )}

      {entry?.day.status==='closed' && !stats ? (
        <div role="alert">Saved cash breakdown unavailable. Reprint disabled.
          {entry.day.closingExpected!=null && <p>Recorded expected cash {fmtMoney(entry.day.closingExpected)}</p>}
          {entry.day.closingCounted!=null && <p>Recorded count {fmtMoney(entry.day.closingCounted)}</p>}
        </div>
      ) : entry ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
            <Badge tone={entry.day.status === 'open' ? 'ok' : 'muted'}>{entry.day.status === 'open' ? 'Open' : 'Closed'}</Badge>
            Opened by {entry.day.openedByName || '—'} with {fmtMoney(entry.day.openingCash)}
            {entry.day.openingReason && <span>· “{entry.day.openingReason}” (suggested {fmtMoney(entry.day.openingSuggested)})</span>}
            {entry.day.status === 'closed' && <span>· Actual Cash in Drawer {fmtMoney(entry.day.closingCounted)} · Cash Shortage / Excess {cashDifference(Number(entry.day.variance))}</span>}
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <KpiTile label="Sales" value={fmtMoney(Number(stats?.salesScope?.total ?? stats?.totalSales ?? 0))} hint={`${stats?.salesScope?.count ?? stats?.totalTransactions ?? 0} invoices · ${stats?.refundCount ?? 0} returns`} />
            <KpiTile label={entry.day.status === 'open' ? 'Cash in drawer (expected)' : 'Cash expected at close'} value={fmtMoney(Number(stats?.expectedCash ?? 0))} hint={`opening ${fmtMoney(entry.day.openingCash)} + cash sales + Cash Received from Riders + Khata − refunds − expenses`} />
            <KpiTile label="Given on khata" value={fmtMoney(Number(stats?.creditSales ?? 0))} hint={entry.khataCustomers != null ? `${entry.khataCustomers} customers` : undefined} />
            <KpiTile label="Khata received" value={fmtMoney(Number(stats?.khataCashReceived ?? 0))} hint={entry.khataPayments != null ? `${entry.khataPayments} payments` : undefined} />
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <Card title="Sales and cash received">
              {stats?.salesScope && <div className="space-y-2 tabular-nums">
                <p>Counter sales ({stats.salesScope.counterCount}) · {fmtMoney(stats.salesScope.counter)}</p>
                <p>Hybrid sales ({stats.salesScope.hybridCount}) · {fmtMoney(stats.salesScope.hybrid)}</p>
                <p>Total sales · {fmtMoney(stats.salesScope.total)} · {stats.salesScope.units} units</p>
              </div>}
              {(stats?.riderCashReceived != null || !!entry.day.linkedCount) && (
                <p className="mt-3" data-testid="day-rider-receipts">Cash Received from Riders ({stats?.riderReceiptCount ?? entry.day.linkedCount + ' linked'}) · {stats?.riderCashReceived==null?'Unavailable':fmtMoney(stats.riderCashReceived)}</p>
              )}
            </Card>
            <Card title="Counter payments" padding="none">
              <table className="w-full text-sm [&_td]:px-4 [&_td]:py-1.5 [&_th]:px-4 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted [&_tr]:border-t [&_tr]:border-border"><tbody>
                {(stats?.paymentBreakdown ?? []).filter((p:any)=>!/^rider receipts$/i.test(p.method)).map((p: any) => <tr key={p.method}><td className="capitalize">{p.method}</td><td className="text-right tabular-nums">{fmtMoney(Number(p.amount))}</td></tr>)}
                <tr><td>Returns</td><td className="text-right tabular-nums text-danger">{fmtMoney(-Number(stats?.totalRefundAmount ?? 0))}</td></tr>
              </tbody></table>
            </Card>
            <Card title="Cash out for this session" padding="none">
              <table className="w-full text-sm [&_td]:px-4 [&_td]:py-1.5 [&_th]:px-4 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted [&_tr]:border-t [&_tr]:border-border"><tbody>
                {entry.cashOut.length ? entry.cashOut.map((c, i) => <tr key={i}><td>{c.description || c.reference || 'Expense'}</td><td className="text-right tabular-nums">{fmtMoney(c.amount)}</td></tr>)
                  : <tr><td className="text-fg-muted">No cash taken out of the drawer.</td><td /></tr>}
                {entry.transfersAfterClose.filter((t) => t.direction !== 'none').map((t) => <tr key={t.id}><td>After closing: {moveLabel(t)} · {t.note}</td><td className="text-right tabular-nums">{fmtMoney(t.direction === 'out' ? -t.amount : t.amount)}</td></tr>)}
              </tbody></table>
            </Card>
          </div>
          <Card title="Top items" padding="none">
            <table className="w-full text-sm [&_td]:px-4 [&_td]:py-1.5 [&_th]:px-4 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted [&_tr]:border-t [&_tr]:border-border"><thead><tr><th>Item</th><th className="!text-right">Qty</th><th className="!text-right">Amount</th></tr></thead><tbody>
              {entry.topItems.length ? entry.topItems.map((t) => <tr key={t.name}><td>{t.name}</td><td className="text-right tabular-nums">{t.qty}</td><td className="text-right tabular-nums">{fmtMoney(t.amount)}</td></tr>)
                : <tr><td colSpan={3} className="text-fg-muted">No sales yet.</td></tr>}
            </tbody></table>
          </Card>
          {entry.steps && (
            <Card title="After closing" data-testid="close-steps">
              {sessionStorage.getItem('closing-print:'+entry.day.id)==='pending' && (cur?.canControl || user?.role==='pos_cashier') ?
                <StepRow name="Daily Closing Report" s={printDay===entry.day.id&&printStep.state==='running'?printStep:{state:'confirm'}} okText="confirmed" skipped={false}
                  onRetry={()=>runPrint(entry.day)} onConfirm={ok=>recordPrint(entry.day.id,ok,ok?'Confirmed printed (print dialog)':'Not printed (print dialog)')}/> :
                <StepLine name="Daily Closing Report" step={entry.steps.print} okText="confirmed" />}
              {(cur?.canControl || user?.role==='pos_cashier') && <Button size="sm" variant="secondary" disabled={printStep.state==='running'} onClick={()=>runPrint(entry.day)}>Print Closing Report (80 mm)</Button>}
              {!closeOpen && printDay===entry.day.id && printStep.state==='failed' && <p role="alert">{printStep.detail}</p>}
              <StepLine name="Backup" step={entry.steps.backup} okText="done" onRetry={cur?.canControl ? () => runBackup(entry.day.id) : undefined} />
            </Card>
          )}
          {entry.day.status === 'closed' && (
            <Card
              title="Changes after closing"
              subtitle="A closed day is not reopened: its Daily Closing Report stays exactly as printed. Mistakes found later are corrected here or in the day they are made."
              data-testid="after-close"
              actions={user?.role === 'admin' ? (
                <div className="flex gap-2">
                  {!openDay && <Button size="sm" variant="secondary" onClick={openMove} disabled={saveBlocked} title={saveBlocked ? blockedTitle : undefined} data-testid="move-cash">Move cash…</Button>}
                  <Button size="sm" variant="secondary" onClick={() => { setFixDay(entry.day); setFixCount(''); setFixReason(''); setFixError(null); }}>Correct the count…</Button>
                </div>
              ) : undefined}
            >
              <div className="grid gap-1 text-sm">
                {summary?.cashInSafe != null && <div className="text-fg-muted" data-testid="cash-in-safe">Cash in the safe (books): <b className="tabular-nums text-fg">{fmtMoney(summary.cashInSafe)}</b></div>}
                {entry.transfersAfterClose.map((t) => (
                  <div key={t.id}>{moveLabel(t)} {fmtMoney(t.amount)} · “{t.note}” · {new Date(t.at).toLocaleString()}{t.journalEntryId ? '' : ' · recorded before this release (no journal)'}</div>
                ))}
                {(entry.afterClose?.countCorrections ?? []).map((c) => (
                  <div key={c.id}>Count corrected {fmtMoney(c.previous)} → <b>{fmtMoney(c.corrected)}</b> ({fmtMoney(c.difference)}) · “{c.reason}”{c.by ? ` · ${c.by}` : ''} · {new Date(c.at).toLocaleString()}</div>
                ))}
                {(entry.afterClose?.corrections ?? []).map((c) => (
                  <div key={c.id}>{c.kind === 'sale' ? 'Sale' : 'Return'} {c.reverses} reversed as {c.number} ({fmtMoney(c.amount)}){c.reason ? ` · “${c.reason}”` : ''} · posted {new Date(c.postedAt).toLocaleString()} {c.postedToShiftId && c.postedToShiftId !== entry.day.id ? '· in a later day' : ''}</div>
                ))}
                {!entry.afterClose?.countCorrections.length && !entry.afterClose?.corrections.length && !entry.transfersAfterClose.length && (
                  <span className="text-fg-muted">Nothing changed after closing.</span>
                )}
                <span className="text-caption text-fg-subtle">A wrong sale or return: reverse or edit it in Sales &amp; Returns (its cash goes through today's day). A wrong count: Correct the count (owner, with a reason). Sales forgotten before closing: ring them up today.</span>
              </div>
            </Card>
          )}
        </>
      ) : (
        summary && shown !== today && <Card><p className="text-sm text-fg-muted">No day was opened on {label(shown)}.</p></Card>
      )}

      <Modal isOpen={moveOpen} onClose={moving ? () => undefined : () => setMoveOpen(false)} title="Move cash after closing" size="sm">
        <form onSubmit={submitMove} className="grid gap-3" data-testid="move-cash-form">
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Move">
            {([['to_safe', 'Drawer → safe'], ['from_safe', 'Safe → drawer'], ['deposit', 'Bank deposit']] as const).map(([k, l]) => (
              <Chip key={k} selected={moveKind === k} onToggle={() => setMoveKind(k)}>{l}</Chip>
            ))}
          </div>
          {moveKind === 'deposit' && (
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-sm" role="radiogroup" aria-label="Deposited from">
                <span className="text-fg-muted">From</span>
                <Chip selected={moveFrom === 'safe'} onToggle={() => setMoveFrom('safe')}>the safe</Chip>
                <Chip selected={moveFrom === 'drawer'} onToggle={() => setMoveFrom('drawer')}>the drawer</Chip>
              </div>
              <label className="grid gap-1 text-sm">
                <span className="font-medium">Into</span>
                <select className="input" value={moveBank} onChange={(e) => setMoveBank(e.target.value)} aria-label="Bank or wallet account">
                  <option value="">Choose the bank or wallet account</option>
                  {banks.map((b) => <option key={b.id} value={b.id}>{b.name}{b.account_type ? ` (${b.account_type})` : ''}</option>)}
                </select>
              </label>
            </div>
          )}
          <p className="text-xs text-fg-muted">
            The drawer should hold {fmtMoney(suggestion?.amount ?? 0)} (the next opening suggestion) · the safe holds {fmtMoney(summary?.cashInSafe ?? 0)} in the books.
            {' '}{moveKind === 'to_safe' ? 'Books: Cash in Safe up, Cash on Hand down.' : moveKind === 'from_safe' ? 'Books: Cash on Hand up, Cash in Safe down.' : `Books: the bank up, ${moveFrom === 'safe' ? 'Cash in Safe' : 'Cash on Hand'} down.`} The closed day's Daily Closing Report does not change.
          </p>
          <MoneyInput label="Amount" value={moveAmount} onValueChange={setMoveAmount} autoFocus />
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Note (required)</span>
            <textarea className="input min-h-16" value={moveNote} onChange={(e) => setMoveNote(e.target.value)} placeholder="e.g. Night cash to the safe · Deposited at HBL" />
          </label>
          {moveError && <p role="alert" className="text-sm text-danger">{moveError}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setMoveOpen(false)} disabled={moving}>Cancel</Button>
            <Button type="submit" variant="primary" loading={moving} disabled={saveBlocked} title={saveBlocked ? blockedTitle : undefined}>Record the move</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={closeOpen} onClose={closing ? () => undefined : closeDialog} title={`Close Business Day · ${(closedDay ?? openDay)?.businessDate ? label((closedDay ?? openDay)!.businessDate!) : ''}`} size="sm">
        {!closedDay ? (
          <form onSubmit={submitClose} className="grid gap-3">
            <MoneyInput label="Actual Cash in Drawer" value={counted} onValueChange={setCounted} autoFocus />
            {expected != null && (
              <div className={`rounded-md p-2 text-sm ${variance && Math.abs(variance) >= 0.01 ? 'bg-warning-soft text-warning' : 'bg-surface-2'}`}>
                Expected Cash in Drawer {fmtMoney(expected)}{variance != null && <> · Cash Shortage / Excess <b>{cashDifference(variance)}</b></>}. This is recorded on the Daily Closing Report.
              </div>
            )}
            {variance != null && Math.abs(variance) >= 0.01 && (
              <label className="grid gap-1 text-sm"><span className="font-medium">Why is the count different? (required)</span>
                <textarea className="input min-h-14" value={varReason} onChange={(e) => setVarReason(e.target.value)} /></label>
            )}
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={wantPrint} onChange={(e) => setWantPrint(e.target.checked)} /> Print Closing Report (80 mm)</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={wantBackup} onChange={(e) => setWantBackup(e.target.checked)} /> Run backup after closing</label>
            <p className="text-xs text-fg-muted">Once closed, the day and its Daily Closing Report do not change. Anything later goes into the next day.</p>
            {closeError && <p role="alert" className="text-sm text-danger">{closeError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={closeDialog}>Cancel</Button>
              <Button type="submit" variant="primary" size="lg" loading={closing} disabled={saveBlocked}>Close Business Day</Button>
            </div>
          </form>
        ) : (
          <div className="grid gap-2" data-testid="close-result">
            <Outcome tone="ok" mark="✓">Day closed. The Daily Closing Report is final.</Outcome>
            <StepRow name="Daily Closing Report" s={printStep} okText="printed" skipped={!wantPrint}
              onRetry={() => runPrint(closedDay)}
              onConfirm={(ok) => recordPrint(closedDay.id, ok, ok ? 'Confirmed printed (print dialog)' : 'Not printed (print dialog)')} />
            <StepRow name="Backup" s={backupStep} okText="done" skipped={!wantBackup} onRetry={() => runBackup(closedDay.id)} />
            <div className="flex justify-end"><Button variant="primary" onClick={closeDialog} disabled={closing || printStep.state === 'running' || backupStep.state === 'running'}>Done</Button></div>
          </div>
        )}
      </Modal>

      <Modal isOpen={!!fixDay} onClose={() => setFixDay(null)} title={`Correct the count · ${fixDay?.businessDate ? label(fixDay.businessDate) : ''}`} size="sm">
        <form onSubmit={submitFix} className="grid gap-3" data-testid="count-correction">
          <p className="text-sm text-fg-muted">
            Counted at close: {fmtMoney(fixDay?.closingCounted)}. The day stays closed and its Daily Closing Report unchanged; the correction is recorded with your reason, posts the difference (cash shortage or overage) today, and the next opening uses the corrected count.
          </p>
          <MoneyInput label="Correct counted cash" value={fixCount} onValueChange={setFixCount} autoFocus />
          <label className="grid gap-1 text-sm"><span className="font-medium">Why was the count wrong? (required)</span>
            <textarea className="input min-h-14" value={fixReason} onChange={(e) => setFixReason(e.target.value)} /></label>
          {fixError && <p role="alert" className="text-sm text-danger">{fixError}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setFixDay(null)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={fixing} disabled={saveBlocked}>Record the correction</Button>
          </div>
        </form>
      </Modal>

      <ExpenseFormModal isOpen={expenseOpen} onClose={() => setExpenseOpen(false)} onSaved={() => { setExpenseOpen(false); void load(); }} />
    </PageLayout>
  );
}

/** One outcome line: badge, text (wraps), then its action. */
function Outcome({ tone, mark, children, action }: { tone: 'ok' | 'bad' | 'info' | 'muted'; mark: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[auto_1fr_auto] items-start gap-2 py-1 text-sm">
      <Badge tone={tone}>{mark}</Badge>
      <span className="min-w-0 break-words">{children}</span>
      <span className="flex gap-1">{action}</span>
    </div>
  );
}

function StepRow({ name, s, okText, skipped, onRetry, onConfirm }: { name: string; s: StepState; okText: string; skipped: boolean; onRetry: () => void; onConfirm?: (ok: boolean) => void }) {
  if (skipped && s.state === 'idle') return <p className="text-sm text-fg-muted">{name}: not asked for.</p>;
  return (
    <div data-step={name}>
      {s.state === 'running' && <Outcome tone="info" mark="…">{name}: working…</Outcome>}
      {s.state === 'ok' && <Outcome tone="ok" mark="✓">{name} {okText}{s.detail ? ` · ${s.detail}` : ''}</Outcome>}
      {s.state === 'failed' && <Outcome tone="bad" mark="✗" action={<Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button>}>{name} failed{s.detail ? `: ${s.detail}` : ''}</Outcome>}
      {s.state === 'confirm' && onConfirm && (
        <Outcome tone="muted" mark="?" action={<><Button size="sm" variant="secondary" onClick={() => onConfirm(true)}>Yes</Button><Button size="sm" variant="secondary" onClick={() => onConfirm(false)}>No</Button></>}>Report generated · awaiting confirmation. Did the Daily Closing Report print?</Outcome>
      )}
    </div>
  );
}

function StepLine({ name, step, okText, onRetry }: { name: string; step: { ok: boolean; detail: string | null } | null; okText: string; onRetry?: () => void }) {
  const action = onRetry && (step == null || !step.ok) ? <Button size="sm" variant="secondary" onClick={onRetry}>{step == null ? 'Run now' : 'Try again'}</Button> : undefined;
  if (step?.detail==='Not printed (print dialog)') return <Outcome tone="muted" mark="–">{name} · not printed</Outcome>;
  if (step == null) return <Outcome tone="muted" mark="–" action={action}>{name} · no recorded outcome</Outcome>;
  if (step.ok) return <Outcome tone="ok" mark="✓">{name} {okText}{step.detail ? ` · ${step.detail}` : ''}</Outcome>;
  return <Outcome tone="bad" mark="✗" action={action}>{name} failed{step.detail ? `: ${step.detail}` : ''}</Outcome>;
}
