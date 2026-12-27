/**
 * WP-08 Option B tender (right column, one screen, no payment modal): customer card (F6), totals, TOTAL DUE, Cash F10 /
 * Online F3 / Khata F8, the method's fields, and one Complete & print F12.
 * - Cash: account, received (EXACT and four quick notes), change due or "short by".
 * - Online: receive-into account and reference.
 * - Khata: balance now / this sale / after; "cash now": the sale goes on khata in full and the cash is recorded at once
 *   as a khata payment into the drawer (same books as a split; createSale's accounting is unchanged).
 * Completion goes through POSContext.completeSale (same payload, parity-tested). Refusals the screen handles itself
 * (approval, no day, no shift) come back through onRefused.
 */
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { usePOS } from '../../../../context/POSContext';
import { POSPaymentMethod } from '../../../../types/pos';
import { usePayFromAccounts } from '../../../../hooks/usePayFromAccounts';
import { formatPayFromAccountLabel, isPosCashStylePayFromAccount, payFromAccountsForPosMethod, resolvePayFromAccountForPos } from '../../../../utils/payFromAccounts';
import { khataApi, shopApi } from '../../../../services/shopApi';
import { m2 } from './posFormat';
import { showAppToast } from '../../../../utils/appToast';
import CustomerCard from './CustomerCard';
import Kbd from './Kbd';

export type Method = 'cash' | 'online' | 'khata' | 'split';
export interface TenderHandle { complete: (approvalToken?: string) => void; setMethod: (m: Method) => void; openCustomer: () => void; openDiscount: () => void }

interface Props {
  saveBlocked: string | null;
  onRefused: (err: any, retry: (approvalToken: string) => void) => void;
  onDone: () => void;
}

const money2 = (n: number) => Math.round(n * 100) / 100;

const TenderPanel = forwardRef<TenderHandle, Props>(function TenderPanel({ saveBlocked, onRefused, onDone }, ref) {
  const { subtotal, taxTotal, discountTotal, grandTotal, customer, cart, completeSale, addPayment, applyGlobalDiscount } = usePOS();
  const { payFromAccounts, reload } = usePayFromAccounts();
  const [method, setMethod] = useState<Method>('cash');
  const [received, setReceived] = useState('');
  const [accountId, setAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [cashNow, setCashNow] = useState('');
  // UAT25 MD-11 / D-08: split one sale between cash and an online (card / bank / wallet) account, using the existing
  // SPLIT-01 path (server allocateSplit): the online part is taken exactly, change comes from cash only.
  const [splitOnline, setSplitOnline] = useState('');
  const [splitOnlineAcc, setSplitOnlineAcc] = useState('');
  const [busy, setBusy] = useState(false);
  const [custOpen, setCustOpen] = useState(false);
  const [discOpen, setDiscOpen] = useState(false);
  const [balance, setBalance] = useState<number | null>(null);
  const receivedRef = useRef<HTMLInputElement>(null);
  const cashNowRef = useRef<HTMLInputElement>(null);
  const discRef = useRef<HTMLButtonElement>(null);
  const backToScan = () => window.dispatchEvent(new Event('pos:refocus'));
  useEffect(() => { if (discOpen) setTimeout(() => discRef.current?.focus(), 0); }, [discOpen]);

  const posMethod = method === 'cash' || method === 'split' ? POSPaymentMethod.CASH : method === 'online' ? POSPaymentMethod.ONLINE : POSPaymentMethod.KHATA;
  const accounts = useMemo(() => (method === 'khata' ? payFromAccountsForPosMethod(payFromAccounts, POSPaymentMethod.CASH) : payFromAccountsForPosMethod(payFromAccounts, posMethod)), [payFromAccounts, method, posMethod]);
  const account = useMemo(() => resolvePayFromAccountForPos(payFromAccounts, method === 'khata' ? POSPaymentMethod.CASH : posMethod, accountId), [payFromAccounts, method, posMethod, accountId]);
  // Strict lists: no fallback, so a cash-only shop never offers its cash account as the "online" leg (no fake banks).
  const onlineAccounts = useMemo(() => payFromAccounts.filter((a) => !isPosCashStylePayFromAccount(a)), [payFromAccounts]);
  const onlineAccount = useMemo(() => onlineAccounts.find((a) => a.id === splitOnlineAcc) ?? onlineAccounts[0], [onlineAccounts, splitOnlineAcc]);
  const canSplit = payFromAccounts.some((a) => isPosCashStylePayFromAccount(a)) && onlineAccounts.length > 0;
  useEffect(() => { setReceived(''); setCashNow(''); setSplitOnline(''); }, [grandTotal]);
  useEffect(() => { setReceived(''); }, [method]);
  useEffect(() => {
    if (!customer || customer.id === 'walk-in') return setBalance(null);
    khataApi.getBalance(customer.id).then((r) => setBalance(Number(r?.balance ?? 0))).catch(() => setBalance(null));
  }, [customer?.id]);

  const recvNum = received.trim() === '' ? grandTotal : Number(received.replace(/[^\d.]/g, '')) || 0;
  const change = money2(recvNum - grandTotal);
  const cashNowNum = Math.min(Math.max(0, Number(cashNow) || 0), grandTotal);
  const khataNeedsCustomer = method === 'khata' && (!customer || customer.id === 'walk-in');
  const splitOnlineNum = money2(Math.max(0, Number(splitOnline.replace(/[^\d.]/g, '')) || 0));
  const splitCashDue = money2(grandTotal - splitOnlineNum);
  const splitCashNum = received.trim() === '' ? Math.max(0, splitCashDue) : Number(received.replace(/[^\d.]/g, '')) || 0;
  const splitChange = money2(splitCashNum - splitCashDue);
  const splitProblem = method !== 'split' ? null
    : !canSplit ? 'Split needs a cash account and an online account.'
    : splitOnlineNum <= 0 ? 'Enter the online (card / bank) amount.'
    : splitOnlineNum >= grandTotal ? 'The online part must be less than the total. Use Online for the full amount.'
    : !onlineAccount ? 'Choose the online account.'
    : splitChange < 0 ? `Cash short by ${m2(-splitChange)}.` : null;
  const canComplete = cart.length > 0 && !busy && !saveBlocked && !(method === 'cash' && change < 0) && !khataNeedsCustomer && !splitProblem && (method === 'khata' || !!account);
  const quick = [...new Set([Math.ceil(grandTotal / 100) * 100, Math.ceil(grandTotal / 500) * 500, 1000, 5000])].filter((v) => v >= grandTotal).slice(0, 4);

  const complete = useCallback(async (approvalToken?: string) => {
    if (!canComplete) {
      if (khataNeedsCustomer) setCustOpen(true);
      return;
    }
    setBusy(true);
    try {
      let acc = account;
      if (method !== 'khata' && !acc) acc = resolvePayFromAccountForPos(await reload(), posMethod, accountId);
      if (method === 'split') {
        const online = onlineAccount;
        if (!acc || !online) return;
        const legs = [
          { id: crypto.randomUUID(), method: POSPaymentMethod.CASH, amount: money2(splitCashNum), chartAccountId: acc.id, chartAccountName: acc.name },
          { id: crypto.randomUUID(), method: POSPaymentMethod.ONLINE, amount: splitOnlineNum, chartAccountId: online.id, chartAccountName: online.name, ...(reference.trim() ? { reference: reference.trim() } : {}) },
        ];
        await completeSale(legs, { quiet: true, approvalToken });
        setMethod('cash');
        setReference('');
        setSplitOnline('');
        onDone();
        return;
      }
      const amount = method === 'khata' ? grandTotal : method === 'cash' ? recvNum : grandTotal;
      const payment = { id: crypto.randomUUID(), method: posMethod, amount, chartAccountId: method === 'khata' ? undefined : acc?.id, chartAccountName: method === 'khata' ? undefined : acc?.name, ...(method === 'online' && reference.trim() ? { reference: reference.trim() } : {}) };
      addPayment(posMethod, amount, payment.reference, method === 'khata' || !acc ? undefined : { chartAccountId: acc.id, name: acc.name });
      const customerId = customer?.id;
      const sale = await completeSale(payment, { quiet: true, approvalToken });
      if (method === 'khata' && cashNowNum > 0 && customerId && sale) {
        // "Cash now": recorded as a khata payment into the drawer, right after the sale.
        try {
          const banks: any[] = await shopApi.getBankAccounts(true).then((r: any) => (Array.isArray(r) ? r : r?.data ?? []));
          const cashBox = banks.find((b) => b.account_type === 'Cash');
          if (!cashBox) throw new Error('no Cash account is set up');
          await khataApi.receivePayment({ customerId, amount: cashNowNum, bankAccountId: String(cashBox.id), note: `Paid now at the counter, sale ${sale.saleNumber}` });
          showAppToast(`Khata sale saved; ${m2(cashNowNum)} received in cash.`, 'success');
        } catch (e: any) {
          showAppToast(`Khata sale saved in full. The ${m2(cashNowNum)} cash payment was NOT recorded: ${e?.error || e?.message || 'failed'}. Receive it on the Khata page.`, 'error', 9000);
        }
      }
      setMethod('cash');
      setReference('');
      onDone();
    } catch (err: any) {
      if (err?.quiet) onRefused(err, (token) => void complete(token));
    } finally {
      setBusy(false);
    }
  }, [canComplete, khataNeedsCustomer, account, method, reload, posMethod, accountId, grandTotal, recvNum, reference, addPayment, customer?.id, completeSale, cashNowNum, payFromAccounts, onDone, onRefused, onlineAccount, splitCashNum, splitOnlineNum]);

  useImperativeHandle(ref, () => ({
    complete: (t?: string) => void complete(t),
    setMethod: (m: Method) => {
      setMethod(m);
      if (m === 'khata' && (!customer || customer.id === 'walk-in')) setCustOpen(true);
      if (m === 'cash') setTimeout(() => { receivedRef.current?.focus(); receivedRef.current?.select(); }, 0);
    },
    openCustomer: () => setCustOpen(true),
    openDiscount: () => setDiscOpen(true),
  }), [complete, customer]);

  return (
    <section aria-label="Payment" className="flex min-h-0 flex-col overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="pos-tender">
      <CustomerCard open={custOpen} onOpen={() => setCustOpen(true)} onClose={() => { setCustOpen(false); if (method === 'khata') setTimeout(() => cashNowRef.current?.focus(), 50); else backToScan(); }} balance={balance} />
      <div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 border-b border-border px-3.5 py-3 text-sm">
        <span className="text-fg-muted">Subtotal</span><span className="text-right font-mono">{m2(subtotal)}</span>
        <button type="button" className="text-left text-fg-muted hover:text-fg" onClick={() => setDiscOpen((v) => !v)}>Discount <Kbd>F5</Kbd></button>
        <span className="text-right font-mono text-danger" data-testid="pos-discount-total">{discountTotal ? `−${m2(discountTotal)}` : '0.00'}</span>
        {discOpen && (
          <div className="col-span-2 flex flex-wrap items-center gap-1.5" data-testid="pos-discount">
            {[0, 5, 10, 20].map((pct) => (
              <button key={pct} ref={pct === 5 ? discRef : undefined} type="button" className="rounded-lg border border-border-strong px-2.5 py-1 font-mono text-caption font-bold hover:border-brand hover:text-brand" onClick={() => { applyGlobalDiscount(pct); setDiscOpen(false); backToScan(); }}>{pct}%</button>
            ))}
            <span className="text-caption text-fg-subtle">on every line</span>
          </div>
        )}
        <span className="text-fg-muted">Tax</span><span className="text-right font-mono">{m2(taxTotal)}</span>
      </div>
      <div className="flex items-baseline justify-between border-b border-border px-3.5 pb-2.5 pt-3.5">
        <span className="text-caption font-bold tracking-[.08em] text-fg-muted">TOTAL DUE</span>
        <span className="font-mono text-5xl font-extrabold leading-none tracking-tight" data-testid="pos-total"><small className="mr-1.5 text-sm font-semibold text-fg-muted">PKR</small>{grandTotal.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
      </div>
      <div className="flex flex-1 flex-col gap-2.5 overflow-auto px-3.5 py-3">
        <div role="tablist" aria-label="Payment method" className={`grid ${canSplit ? 'grid-cols-4' : 'grid-cols-3'} gap-1.5 rounded-xl bg-surface-3 p-1`}>
          {([['cash', 'Cash', 'F10'], ['online', 'Online', 'F3'], ['khata', 'Khata', 'F8'], ...(canSplit ? [['split', 'Split', 'Cash+Online']] : [])] as [Method, string, string][]).map(([m, label, k]) => (
            <button key={m} type="button" role="tab" aria-selected={method === m} onClick={() => { setMethod(m); if (m === 'khata' && khataNeedsCustomer) setCustOpen(true); }}
              className={`flex flex-col items-center gap-0.5 rounded-[9px] px-1.5 py-2 text-meta font-semibold ${method === m ? 'bg-surface-1 text-fg shadow-sm' : 'text-fg-muted'}`}>
              <span>{label}</span><span className="font-mono text-micro opacity-70">{k}</span>
            </button>
          ))}
        </div>
        {method !== 'khata' && (
          <label className="grid gap-1">
            <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">{method === 'cash' || method === 'split' ? 'Cash account' : 'Receive into'}</span>
            <select className="input" value={account?.id ?? ''} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{formatPayFromAccountLabel(a)}</option>)}
            </select>
          </label>
        )}
        {method === 'cash' && (
          <>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Received</span>
              <div className="flex items-center overflow-hidden rounded-xl border-2 border-border-strong focus-within:border-brand focus-within:shadow-[0_0_0_4px_var(--brand-soft)]">
                <span className="px-3 text-sm font-bold text-fg-muted">PKR</span>
                <input ref={receivedRef} id="pos-received" inputMode="decimal" aria-label="Cash received" className="min-w-0 flex-1 border-0 bg-transparent px-1 py-2 font-mono text-3xl font-extrabold outline-none"
                  value={received === '' ? String(grandTotal) : received} onChange={(e) => setReceived(e.target.value)} onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void complete(); } }} />
                <button type="button" className="self-stretch border-l border-border bg-surface-2 px-3.5 text-caption font-bold" onClick={() => setReceived(String(grandTotal))}>EXACT</button>
              </div>
            </label>
            <div className="grid grid-cols-4 gap-1.5">
              {quick.map((v) => <button key={v} type="button" className="rounded-[10px] border border-border-strong py-2 font-mono text-sm font-bold hover:border-brand hover:text-brand" onClick={() => setReceived(String(v))}>{v.toLocaleString()}</button>)}
            </div>
            <div className={`flex items-baseline justify-between rounded-xl px-3.5 py-2.5 font-bold ${change < 0 ? 'bg-danger-soft text-danger' : 'bg-success-soft text-success'}`} data-testid="pos-change">
              <span>{change < 0 ? 'Short by' : 'Change due'}</span><span className="font-mono text-4xl font-extrabold">{m2(Math.abs(change))}</span>
            </div>
          </>
        )}
        {method === 'split' && (
          <div className="grid gap-2" data-testid="pos-split">
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Online account</span>
              <select className="input" aria-label="Split online account" value={onlineAccount?.id ?? ''} onChange={(e) => setSplitOnlineAcc(e.target.value)}>
                {onlineAccounts.map((a) => <option key={a.id} value={a.id}>{formatPayFromAccountLabel(a)}</option>)}
              </select>
            </label>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Online amount (card / bank)</span>
              <input className="input font-mono" inputMode="decimal" aria-label="Split online amount" value={splitOnline} placeholder="0" onChange={(e) => setSplitOnline(e.target.value)} />
            </label>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Cash received (cash due {m2(Math.max(0, splitCashDue))})</span>
              <input className="input font-mono" inputMode="decimal" aria-label="Split cash received" value={received === '' ? String(Math.max(0, splitCashDue)) : received} onFocus={(e) => e.target.select()} onChange={(e) => setReceived(e.target.value)} />
            </label>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Reference <span className="normal-case">(optional)</span></span>
              <input className="input" placeholder="Last 4 digits / TID" value={reference} onChange={(e) => setReference(e.target.value)} />
            </label>
            {splitProblem ? <p role="status" className="text-sm text-danger" data-testid="pos-split-problem">{splitProblem}</p> : (
              <div className="flex items-baseline justify-between rounded-xl bg-success-soft px-3.5 py-2.5 font-bold text-success" data-testid="pos-split-change"><span>Change from cash</span><span className="font-mono text-3xl font-extrabold">{m2(splitChange)}</span></div>
            )}
          </div>
        )}
        {method === 'online' && (
          <>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Reference <span className="normal-case">(optional)</span></span>
              <input className="input" placeholder="Last 4 digits / TID" value={reference} onChange={(e) => setReference(e.target.value)} />
            </label>
            <div className="flex items-baseline justify-between rounded-xl bg-success-soft px-3.5 py-2.5 font-bold text-success"><span>Amount</span><span className="font-mono text-4xl font-extrabold">{m2(grandTotal)}</span></div>
          </>
        )}
        {method === 'khata' && (khataNeedsCustomer ? (
          <div className="rounded-xl bg-surface-2 px-3 py-2.5 text-sm">Pick a customer first — <Kbd>F6</Kbd></div>
        ) : (
          <>
            <div className="grid grid-cols-[1fr_auto] gap-x-2.5 gap-y-1 rounded-xl bg-surface-2 px-3 py-2.5 text-meta" data-testid="pos-khata">
              <span>Balance now</span><span className="text-right font-mono font-semibold">{balance == null ? '—' : m2(balance)}</span>
              <span>This sale</span><span className="text-right font-mono font-semibold">+ {m2(grandTotal)}</span>
              {cashNowNum > 0 && <><span>Cash now</span><span className="text-right font-mono font-semibold">− {m2(cashNowNum)}</span></>}
              <span className="font-bold">After</span><span className="text-right font-mono text-md font-semibold">{balance == null ? '—' : m2(balance + grandTotal - cashNowNum)}</span>
              {customer?.creditLimit ? <><span>Credit limit</span><span className="text-right font-mono font-semibold">{m2(customer.creditLimit)}{balance != null && balance + grandTotal - cashNowNum > customer.creditLimit ? <span className="text-warning"> · over</span> : null}</span></> : null}
            </div>
            <label className="grid gap-1">
              <span className="text-caption font-semibold uppercase tracking-wide text-fg-muted">Cash now (split)</span>
              <input ref={cashNowRef} className="input font-mono" inputMode="decimal" aria-label="Cash now" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void complete(); } }} value={cashNow} placeholder="0" onChange={(e) => setCashNow(e.target.value)} />
            </label>
          </>
        ))}
      </div>
      <button type="button" data-testid="pos-complete" disabled={!canComplete} title={saveBlocked ?? undefined} onClick={() => void complete()}
        className="mx-3.5 mb-3.5 flex items-center justify-center gap-2.5 rounded-[14px] bg-brand p-4 text-title font-extrabold text-brand-fg shadow-brand hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none">
        {busy ? 'Saving…' : '✓ Complete & print'} <Kbd onBrand>F12</Kbd>
      </button>
    </section>
  );
});

export default TenderPanel;
