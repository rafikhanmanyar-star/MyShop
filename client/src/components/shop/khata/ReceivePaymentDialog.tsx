/**
 * Receive payment (R): amount (defaults to the full balance; 25 % / 50 % / Full), deposit account, the drawer or safe
 * when the account is Cash, note; applied oldest first by the server, or to invoices picked here. One idempotent post
 * (khataApi.receivePayment); saving is blocked while the service is unreachable.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import { useSaveBlocked } from '../../shell/reachability';
import CashSourcePicker, { type CashSourceChoice } from '../../corrections/CashSourcePicker';
import { useAuth } from '../../../context/AuthContext';
import { khataApi, type KhataLedgerEntry, type ShopBankAccount } from '../../../services/shopApi';
import { normalizeWhatsAppPhone, openWhatsAppTextMessage } from '../../../services/procurement/purchaseOrderPdf';
import { CURRENCY } from '../../../constants';
import {
  allocateToDebits, debitRemaining, formatMoney, isOpenDebit, money, PAID_EPS, paymentDescriptionPreview,
  referenceLabel, roundMoney, shortDate, sortOldestFirst, type KhataContact,
} from './khataModel';
import { paymentConfirmationText } from './statement';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

export interface ReceiveRequest {
  customerId: string | null;
  /** Fixed to the ledger it was opened from. */
  locked: boolean;
  /** Opened from one invoice row: pick that invoice with its due amount. */
  debit?: KhataLedgerEntry;
}

export interface ReceivePaymentDialogProps {
  request: ReceiveRequest | null;
  contacts: KhataContact[];
  depositAccounts: ShopBankAccount[];
  balanceOf: (customerId: string) => number;
  onClose: () => void;
  onDone: () => void | Promise<void>;
}

export default function ReceivePaymentDialog({ request, contacts, depositAccounts, balanceOf, onClose, onDone }: ReceivePaymentDialogProps) {
  const { user } = useAuth();
  const saveBlocked = useSaveBlocked();
  const amountRef = useRef<HTMLInputElement>(null);
  const [customerId, setCustomerId] = useState('');
  const [locked, setLocked] = useState(false);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [cashSource, setCashSource] = useState<CashSourceChoice>(null);
  const [pick, setPick] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [ledger, setLedger] = useState<KhataLedgerEntry[]>([]);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // UAT25 MD-06: typed data is not lost silently (Escape, X, outside click or Cancel ask first).
  const [touched, setTouched] = useState(false);
  const guard = useUnsavedGuard(touched && !submitting);

  // Fresh form each time the dialog opens.
  useEffect(() => {
    if (!request) return;
    const cid = request.customerId ?? '';
    setCustomerId(cid);
    setLocked(request.locked && !!cid);
    setNote('');
    setError(null);
    setTouched(false);
    setCashSource(null);
    // Never assume where the money went: only a shop with a single cash/bank account gets it chosen for it.
    setBankAccountId(depositAccounts.length === 1 ? depositAccounts[0].id : '');
    if (request.debit) {
      setPick(true);
      setSelected([request.debit.id]);
      setAmount(String(debitRemaining(request.debit)));
    } else {
      setPick(false);
      setSelected([]);
      const b = cid ? balanceOf(cid) : 0;
      setAmount(b > PAID_EPS ? String(roundMoney(b)) : '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  // Accounts that load after the dialog opened: the same rule (one account only).
  useEffect(() => {
    if (request && !bankAccountId && depositAccounts.length === 1) setBankAccountId(depositAccounts[0].id);
  }, [request, depositAccounts, bankAccountId]);

  useEffect(() => {
    if (!request || !customerId) {
      setLedger([]);
      return;
    }
    let cancelled = false;
    setLedgerLoading(true);
    khataApi
      .getLedger(customerId)
      .then((d) => !cancelled && setLedger(Array.isArray(d) ? d : []))
      .catch(() => !cancelled && setLedger([]))
      .finally(() => !cancelled && setLedgerLoading(false));
    return () => {
      cancelled = true;
    };
  }, [request, customerId]);

  const unpaid = useMemo(() => sortOldestFirst(ledger.filter(isOpenDebit)), [ledger]);
  const outstanding = useMemo(() => roundMoney(unpaid.reduce((s, e) => s + debitRemaining(e), 0)), [unpaid]);
  const selectedTotal = useMemo(() => roundMoney(unpaid.filter((e) => selected.includes(e.id)).reduce((s, e) => s + debitRemaining(e), 0)), [unpaid, selected]);
  const entered = Number.isFinite(parseFloat(amount)) && parseFloat(amount) > 0 ? roundMoney(parseFloat(amount)) : 0;
  const usePick = pick && selected.length > 0;
  const allocations = useMemo(() => (usePick && entered > 0 ? allocateToDebits(unpaid, selected, entered) : []), [usePick, unpaid, selected, entered]);
  const description = useMemo(() => {
    if (!allocations.length) return null;
    const total = roundMoney(allocations.reduce((s, a) => s + a.amount, 0));
    if (total <= PAID_EPS) return null;
    return paymentDescriptionPreview(
      allocations.map((a) => {
        const inv = unpaid.find((e) => e.id === a.debitLedgerId);
        return { ref: inv ? referenceLabel(inv) : a.debitLedgerId, amount: a.amount };
      }),
      total,
      note
    );
  }, [allocations, unpaid, note]);

  const contact = contacts.find((c) => c.id === customerId);
  const balance = customerId ? balanceOf(customerId) : 0;
  const base = usePick ? selectedTotal : balance;
  const account = depositAccounts.find((a) => a.id === bankAccountId);
  // UAT25 MD-07: no customer-advance workflow, so a payment may not exceed what is owed (server refuses it too).
  const overpaid = !usePick && entered > roundMoney(balance) + PAID_EPS;
  const viaSafe = account?.account_type === 'Cash' && !!cashSource?.safe;
  const safeNoteMissing = viaSafe && !(cashSource?.note ?? '').trim();
  const canSubmit = !saveBlocked && !submitting && !!customerId && !!bankAccountId && depositAccounts.length > 0 && entered > 0 && !overpaid && !safeNoteMissing;

  const toggle = (id: string) => {
    setTouched(true);
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setSelected(next);
    const sum = roundMoney(unpaid.filter((e) => next.includes(e.id)).reduce((s, e) => s + debitRemaining(e), 0));
    if (sum > PAID_EPS) setAmount(sum.toFixed(2));
  };

  const close = () => {
    if (!submitting) void guard(onClose);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const value = parseFloat(amount);
    if (!customerId || !bankAccountId || !value || value <= 0) return;
    if (!usePick && value > roundMoney(balance) + PAID_EPS) {
      setError(`Amount (${money(value)}) is more than the customer owes (${money(Math.max(0, balance))}).`);
      return;
    }
    let allocs: Array<{ debitLedgerId: string; amount: number }> = [];
    if (usePick) {
      if (value > selectedTotal + 0.01) {
        setError(`Amount (${money(value)}) is more than the total due on the chosen invoices (${money(selectedTotal)}).`);
        return;
      }
      allocs = allocateToDebits(unpaid, selected, value);
      if (!allocs.length) return setError('Enter a positive amount to apply to the chosen invoices.');
      if (Math.abs(roundMoney(allocs.reduce((s, a) => s + a.amount, 0)) - roundMoney(value)) > 0.01) {
        return setError('Could not apply the payment to the chosen invoices. Check the amount and try again.');
      }
    }
    const payName = contact?.name || 'Customer';
    const payPhone = contact?.contact_no ?? null;
    const payNote = note.trim();
    setSubmitting(true);
    try {
      await khataApi.receivePayment({
        customerId,
        amount: value,
        bankAccountId,
        note: payNote || undefined,
        ...(allocs.length > 0 ? { allocations: allocs } : {}),
        cashSource,
      });
      setCashSource(null);
      onClose();
      await onDone();
      if (normalizeWhatsAppPhone(payPhone)) {
        openWhatsAppTextMessage(paymentConfirmationText({ customerName: payName, amount: value, note: description || payNote || undefined }), payPhone ?? undefined);
      }
    } catch (err: any) {
      setError(err?.message?.trim() || err?.error?.trim() || 'Failed to record the payment. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={!!request} onClose={close} title={contact ? `Receive payment · ${contact.name}` : 'Receive payment'} size="lg" initialFocusRef={amountRef}>
      <form onSubmit={submit} className="flex flex-col gap-4" data-testid="receive-payment-form">
        {!locked ? (
          <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
            Customer
            <select className="input" value={customerId} required onChange={(e) => {
              setCustomerId(e.target.value);
              setSelected([]);
              setPick(false);
              const b = e.target.value ? balanceOf(e.target.value) : 0;
              setAmount(b > PAID_EPS ? String(roundMoney(b)) : '');
            }}>
              <option value="">Choose a customer</option>
              {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.contact_no ? ` — ${c.contact_no}` : ''}</option>)}
            </select>
          </label>
        ) : (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm">
            <span className="text-fg-muted">{contact?.contact_no || 'No phone on record'} · balance <b className="num text-fg">{money(balance)}</b></span>
            <button type="button" className="text-caption font-semibold text-brand hover:underline" onClick={() => setLocked(false)}>Change customer</button>
          </div>
        )}

        <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
          Amount ({CURRENCY})
          <input ref={amountRef} className="input num h-12 text-2xl font-semibold" type="number" step="0.01" min="0.01" required placeholder="0" aria-label="Amount" value={amount} onChange={(e) => { setAmount(e.target.value); setTouched(true); }} />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" size="sm" disabled={base <= PAID_EPS} onClick={() => setAmount(roundMoney(base * 0.25).toFixed(2))}>25%</Button>
          <Button type="button" variant="secondary" size="sm" disabled={base <= PAID_EPS} onClick={() => setAmount(roundMoney(base * 0.5).toFixed(2))}>50%</Button>
          <Button type="button" variant="primary" size="sm" disabled={base <= PAID_EPS} onClick={() => setAmount(roundMoney(base).toFixed(2))}>Full {money(base)}</Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
            Received into
            <select className="input" aria-label="Deposit to cash or bank account" value={bankAccountId} required onChange={(e) => { setBankAccountId(e.target.value); setTouched(true); }}>
              <option value="">Choose cash or bank account</option>
              {depositAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.account_type ? ` (${a.account_type})` : ''}</option>)}
            </select>
          </label>
          <div className="flex flex-col gap-1 text-meta font-medium text-fg-muted" data-owner="WP-09" title="Not available yet: a payment is dated when it is saved.">
            Date
            <input className="input" value="Today" disabled readOnly aria-label="Date" />
          </div>
        </div>
        {account ? (
          <p className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm" data-testid="receive-into">
            {viaSafe ? (
              <>Received into <b className="text-fg">Cash in Safe</b>{' '}<span className="text-fg-muted">— the safe, not drawer cash; the drawer is not changed (owner note required)</span></>
            ) : (
              <>Received into <b className="text-fg">{account.name}</b>{' '}
              <span className="text-fg-muted">
                {account.account_type === 'Cash' ? '— cash, counted in the drawer' : `— ${account.account_type || 'bank'}, not drawer cash`}
              </span></>
            )}
          </p>
        ) : depositAccounts.length === 0 ? (
          <p className="rounded-md border border-warning bg-warning-soft px-3 py-2 text-sm text-fg" role="alert" data-testid="receive-into-none">
            No cash or bank account is set up, so a payment cannot be recorded yet. The owner can add one in Settings › Accounting › Cash & Bank Accounts.
          </p>
        ) : (
          depositAccounts.length > 1 && (
            <p className="rounded-md border border-warning bg-warning-soft px-3 py-2 text-sm text-fg" role="status" data-testid="receive-into">
              Choose where the money went — cash in the drawer, or a bank or wallet account.
            </p>
          )
        )}
        {account?.account_type === 'Cash' && (
          <CashSourcePicker value={cashSource} onChange={(v) => { setCashSource(v); setTouched(true); }} isOwner={user?.role === 'admin'} userId={user?.id} defaultLabel="My open shift's drawer" />
        )}
        <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
          <span>Note <span className="font-normal text-fg-subtle">optional</span></span>
          <input className="input" value={note} placeholder="e.g. Cash received" onChange={(e) => { setNote(e.target.value); setTouched(true); }} />
        </label>

        <div className="flex flex-col gap-2 rounded-md border border-border p-3">
          <div className="flex flex-wrap items-center gap-2 text-meta text-fg-muted">
            Apply to
            <Chip selected={!pick} onToggle={() => { setPick(false); setSelected([]); }}>Oldest invoices first</Chip>
            <Chip selected={pick} onToggle={() => setPick(true)} disabled={!unpaid.length}>Pick invoices</Chip>
            <span className="ml-auto text-caption text-fg-subtle">Outstanding {money(outstanding)}</span>
          </div>
          {pick && (
            ledgerLoading ? <p className="text-caption text-fg-subtle">Loading invoices…</p> : (
              <div className="max-h-48 overflow-y-auto">
                {unpaid.map((inv) => (
                  <label key={inv.id} className="flex cursor-pointer items-center gap-2.5 border-b border-border py-1.5 text-sm last:border-b-0">
                    <input type="checkbox" className="size-4 accent-[var(--brand)]" checked={selected.includes(inv.id)} onChange={() => toggle(inv.id)} aria-label={`Invoice ${referenceLabel(inv)}`} />
                    <span className="font-medium text-fg">{referenceLabel(inv)}</span>
                    <span className="text-caption text-fg-subtle">{shortDate(inv.created_at)}</span>
                    <span className="num ml-auto text-fg">{formatMoney(debitRemaining(inv))}</span>
                  </label>
                ))}
              </div>
            )
          )}
          {description && <p className="text-caption text-fg-muted">Saved as: {description}</p>}
        </div>

        <label className="flex items-center gap-2 text-xs text-fg-muted" data-owner="WP-09" title="Not available yet: a printed payment receipt.">
          <input type="checkbox" disabled className="size-4" /> Print payment receipt <span className="text-fg-subtle">(not available yet)</span>
        </label>

        {overpaid && !error && <p role="status" className="text-sm text-danger" data-testid="receive-over">More than the customer owes ({money(Math.max(0, balance))}). Enter at most that amount.</p>}
        {safeNoteMissing && <p role="status" className="text-caption text-warning">Add a note saying why the cash goes to the safe.</p>}
        {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-2.5 text-sm text-danger">{error}</div>}
        {saveBlocked && <p className="text-caption text-warning">{saveBlocked}</p>}

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <span className="mr-auto text-caption text-fg-muted">Balance after <b className="num text-fg">{money(Math.max(0, roundMoney(balance - entered)))}</b></span>
          <Button type="button" variant="secondary" onClick={close} disabled={submitting}>Cancel</Button>
          <Button type="submit" size="lg" kbd="Enter" loading={submitting} disabled={!canSubmit} title={saveBlocked ?? undefined}>
            {account ? `Receive ${entered > 0 ? money(entered) + ' ' : ''}into ${viaSafe ? 'the safe' : account.name}` : 'Choose the account first'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
