import React, { useMemo, useState } from 'react';
import { Users } from 'lucide-react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import EmptyState from '../../ui/EmptyState';
import type { KhataLedgerEntry } from '../../../services/shopApi';
import { normalizeWhatsAppPhone, openWhatsAppTextMessage } from '../../../services/procurement/purchaseOrderPdf';
import { showAppToast } from '../../../utils/appToast';
import { isOverdue, ledgerLines, money, PAID_EPS, type CustomerRow } from './khataModel';
import { groupLedger } from './ledgerGroups';
import LedgerTable, { type CorrectTarget } from './LedgerTable';
import { ledgerCsv, reminderText, whatsappStatementText } from './statement';

type TypeFilter = 'all' | 'sales' | 'payments';

export interface CustomerLedgerPanelProps {
  customer: CustomerRow | null;
  ledger: KhataLedgerEntry[];
  balance: number | null;
  onReceive: (entry?: KhataLedgerEntry) => void;
  onCorrect: (t: CorrectTarget) => void;
  onOpenSale: (invoice: string) => void;
  onPrintStatement: () => void;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Right side of the split view: the customer, their balance, and the ledger with a type and date filter. */
export default function CustomerLedgerPanel({ customer, ledger, balance, onReceive, onCorrect, onOpenSale, onPrintStatement }: CustomerLedgerPanelProps) {
  const [type, setType] = useState<TypeFilter>('all');
  const [range, setRange] = useState<{ on: boolean; from: string; to: string }>({ on: false, from: '', to: '' });

  const lines = useMemo(() => ledgerLines(ledger), [ledger]);
  const byId = useMemo(() => new Map(ledger.map((e) => [e.id, e])), [ledger]);
  const shown = useMemo(() => {
    const fromT = range.on && range.from ? new Date(`${range.from}T00:00:00`).getTime() : -Infinity;
    const toT = range.on && range.to ? new Date(`${range.to}T23:59:59.999`).getTime() : Infinity;
    return lines.filter((l) => {
      const t = new Date(l.entry.created_at).getTime();
      if (t < fromT || t > toT) return false;
      if (type === 'sales') return l.entry.type === 'debit';
      if (type === 'payments') return l.entry.type === 'credit';
      return true;
    });
  }, [lines, type, range]);
  const rows = useMemo(() => groupLedger(shown), [shown]);

  if (!customer) {
    return (
      <section className="flex min-w-0 flex-1 items-center justify-center bg-surface-1" data-testid="khata-ledger-panel">
        <EmptyState icon={<Users />} title="Pick a customer" description="Choose a customer on the left to see their ledger and receive a payment." />
      </section>
    );
  }

  const bal = balance ?? customer.balance;
  const phone = customer.phone;
  const hasPhone = !!normalizeWhatsAppPhone(phone);

  const copyWhatsApp = async () => {
    const ok = await copyText(whatsappStatementText(customer.name, bal, ledger));
    showAppToast(ok ? 'WhatsApp message copied' : 'Could not copy — your browser blocked the clipboard', ok ? 'success' : 'error');
  };
  const sendWhatsApp = (text: string) => openWhatsAppTextMessage(text, phone ?? undefined);
  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob(['﻿' + ledgerCsv(shown)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `khata-${customer.name.replace(/\s+/g, '_') || customer.id}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  return (
    <section className="flex min-w-0 flex-1 flex-col bg-bg" data-testid="khata-ledger-panel">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border bg-surface-1 px-4 py-3.5">
        <div className="min-w-0">
          <h2 className="truncate text-title font-semibold text-fg">{customer.name}</h2>
          <p className="text-caption text-fg-muted">
            {phone || 'No phone on record'}
            <span className="text-fg-subtle" data-owner="WP-09" title="Not available yet: credit limits are not stored for customers."> · no credit limit</span>
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button kbd="R" onClick={() => onReceive()}>Receive payment</Button>
            <Button variant="secondary" onClick={onPrintStatement}>Print statement</Button>
            <Button variant="secondary" onClick={() => void copyWhatsApp()}>Copy WhatsApp</Button>
            <span data-owner="WP-09" title="Not available yet: editing a customer's name, phone or credit limit.">
              <Button variant="ghost" disabled>Edit</Button>
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-3 text-caption">
            <button type="button" className="text-brand hover:underline disabled:text-fg-subtle disabled:no-underline" disabled={!hasPhone} title={hasPhone ? undefined : 'Needs a valid mobile number (03… or 923…)'} onClick={() => sendWhatsApp(whatsappStatementText(customer.name, bal, ledger))}>
              Send statement on WhatsApp
            </button>
            <button type="button" className="text-brand hover:underline disabled:text-fg-subtle disabled:no-underline" disabled={!hasPhone || bal <= PAID_EPS} onClick={() => sendWhatsApp(reminderText(customer.name, bal, ledger))}>
              Send reminder
            </button>
            <button type="button" className="text-brand hover:underline disabled:text-fg-subtle disabled:no-underline" disabled={!shown.length} onClick={exportCsv}>
              Export CSV
            </button>
          </div>
        </div>
        <div className="text-right">
          <div className="flex items-center justify-end gap-1.5 text-caption text-fg-muted">
            Balance {isOverdue(customer) && <Badge tone="bad">oldest {customer.oldestOpenDays} days</Badge>}
          </div>
          <div className={`num text-4xl font-bold leading-9 tracking-[-0.02em] ${bal > PAID_EPS ? 'text-fg' : 'text-success'}`} data-testid="khata-balance">{money(bal)}</div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-card">
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
            <h3 className="text-ui font-semibold text-fg">Ledger</h3>
            <span className="text-caption text-fg-subtle">{shown.length} of {lines.length} entries</span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {(['all', 'sales', 'payments'] as const).map((k) => (
                <Chip key={k} selected={type === k} onToggle={() => setType(k)}>{k === 'all' ? 'All' : k === 'sales' ? 'Sales' : 'Payments'}</Chip>
              ))}
              <Button size="sm" variant={range.on ? 'secondary' : 'ghost'} aria-pressed={range.on} onClick={() => setRange((r) => ({ ...r, on: !r.on }))}>Date range</Button>
            </div>
            {range.on && (
              <div className="flex w-full flex-wrap items-center justify-end gap-2 text-caption text-fg-muted">
                <label className="flex items-center gap-1.5">From <input type="date" className="input h-8 py-0 text-xs" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} /></label>
                <label className="flex items-center gap-1.5">To <input type="date" className="input h-8 py-0 text-xs" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} /></label>
              </div>
            )}
          </div>
          {lines.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-fg-muted">No entries for this customer yet.</p>
          ) : rows.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-fg-muted">No entries match this filter.</p>
          ) : (
            <LedgerTable rows={rows} byId={byId} onReceive={(e) => onReceive(e)} onCorrect={onCorrect} onOpenSale={onOpenSale} />
          )}
        </div>
      </div>
    </section>
  );
}
