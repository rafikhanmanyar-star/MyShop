import React, { useState } from 'react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import type { KhataLedgerEntry } from '../../../services/shopApi';
import { debitRemaining, formatMoney, isOpenDebit, kindTone, referenceLabel, saleInvoiceOf, shortDate, type LedgerLine } from './khataModel';
import type { LedgerRow } from './ledgerGroups';

export type CorrectTarget = { entity: 'khata_payment' | 'khata_entry'; id: string; action: 'edit' | 'reverse' };

const statusText = (s: string) => (s === 'reversal' ? 'Reversal' : s === 'correction' ? 'Corrected entry' : 'Reversed');
const entityOf = (e: KhataLedgerEntry): CorrectTarget['entity'] => (e.type === 'credit' && !e.order_id ? 'khata_payment' : 'khata_entry');
const n = (v: number) => (v ? formatMoney(v) : '');

/** Ledger lines oldest first: date, type, reference, debit, credit, running balance, and the row actions. */
export default function LedgerTable({
  rows,
  byId,
  onReceive,
  onCorrect,
  onOpenSale,
}: {
  rows: LedgerRow[];
  byId: Map<string, KhataLedgerEntry>;
  onReceive: (entry: KhataLedgerEntry) => void;
  onCorrect: (t: CorrectTarget) => void;
  onOpenSale: (invoice: string) => void;
}) {
  const [open, setOpen] = useState<string[]>([]);
  const ref = (e: KhataLedgerEntry) => {
    const inv = saleInvoiceOf(e);
    const label = referenceLabel(e);
    return inv ? (
      <button type="button" className="font-medium text-brand hover:underline" onClick={() => onOpenSale(inv)}>{label}</button>
    ) : (
      <span className="text-fg-muted">{label}</span>
    );
  };
  const actions = (l: LedgerLine) => {
    const e = l.entry;
    return (
      <>
        {isOpenDebit(e) && !e.correction_status && (
          <Button size="sm" variant="secondary" onClick={() => onReceive(e)} title={`Due ${formatMoney(debitRemaining(e))}`}>Receive</Button>
        )}{' '}
        {e.correction_status ? (
          <Badge tone="muted">{statusText(e.correction_status)}</Badge>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => onCorrect({ entity: entityOf(e), id: e.id, action: 'reverse' })}>Correct…</Button>
        )}
      </>
    );
  };
  const cells = 'text-right font-mono tabular-nums';

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] border-collapse text-sm" data-testid="khata-ledger">
        <thead>
          <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
            <th>Date</th><th>Type</th><th>Ref</th><th className="!text-right">Debit</th><th className="!text-right">Credit</th><th className="!text-right">Balance</th><th />
          </tr>
        </thead>
        <tbody className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2">
          {rows.map((r) => {
            if (r.kind === 'line') {
              const l = r.line;
              const due = isOpenDebit(l.entry) && debitRemaining(l.entry) < l.entry.amount - 0.009;
              return (
                <tr key={l.entry.id} className={`hover:bg-surface-2 ${l.entry.correction_status ? 'text-fg-subtle' : ''}`}>
                  <td className="whitespace-nowrap text-fg-muted">{shortDate(l.entry.created_at)}</td>
                  <td><Badge tone={kindTone(l.kind)}>{l.kind}</Badge></td>
                  <td className="max-w-[220px] truncate" title={l.entry.note ?? undefined}>{ref(l.entry)}</td>
                  <td className={cells}>{n(l.debit)}{due && <div className="text-caption text-fg-subtle">due {formatMoney(debitRemaining(l.entry))}</div>}</td>
                  <td className={`${cells} text-success`}>{n(l.credit)}</td>
                  <td className={`${cells} font-semibold`}>{formatMoney(l.running)}</td>
                  <td className="whitespace-nowrap text-right">{actions(l)}</td>
                </tr>
              );
            }
            const expanded = open.includes(r.key);
            return (
              <React.Fragment key={r.key}>
                <tr className="hover:bg-surface-2">
                  <td className="whitespace-nowrap text-fg-muted">{shortDate(r.first.created_at)}</td>
                  <td><Badge tone="ok">Payment</Badge></td>
                  <td className="max-w-[220px] truncate text-fg-muted" title={r.first.note ?? undefined}>{referenceLabel(r.first)} · {r.lines.length} invoices</td>
                  <td className={cells} />
                  <td className={`${cells} text-success`}>{formatMoney(r.total)}</td>
                  <td className={`${cells} font-semibold`}>{formatMoney(r.running)}</td>
                  <td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setOpen((o) => (expanded ? o.filter((k) => k !== r.key) : [...o, r.key]))}>
                      {expanded ? 'Hide' : 'Details'}
                    </Button>{' '}
                    {r.first.correction_status ? (
                      <Badge tone="muted">{statusText(r.first.correction_status)}</Badge>
                    ) : (
                      <Button size="sm" variant="ghost" onClick={() => onCorrect({ entity: 'khata_payment', id: r.first.id, action: 'reverse' })}>Correct…</Button>
                    )}
                  </td>
                </tr>
                {expanded &&
                  r.lines.map((l) => {
                    const debit = byId.get(l.entry.linked_debit_id || '');
                    return (
                      <tr key={`${r.key}:${l.entry.id}`} className="bg-surface-2 text-xs">
                        <td className="text-fg-subtle">↳</td>
                        <td className="text-fg-muted">Settles</td>
                        <td>{debit ? ref(debit) : <span className="text-fg-muted">{`INV-${(l.entry.linked_debit_id || '').slice(0, 8).toUpperCase()}`}</span>}</td>
                        <td className={cells} />
                        <td className={`${cells} text-success`}>{formatMoney(l.credit)}</td>
                        <td className={cells} />
                        <td className="whitespace-nowrap text-right">
                          {l.entry.correction_status ? (
                            <Badge tone="muted">{l.entry.correction_status === 'correction' ? 'Corrected payment' : 'Reversed'}</Badge>
                          ) : (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => onCorrect({ entity: 'khata_payment', id: l.entry.id, action: 'edit' })}>Edit</Button>{' '}
                              <Button size="sm" variant="ghost" onClick={() => onCorrect({ entity: 'khata_payment', id: l.entry.id, action: 'reverse' })}>Reverse</Button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
