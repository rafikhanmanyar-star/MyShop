import React from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import Badge from '../../ui/Badge';
import { showAppToast } from '../../../utils/appToast';
import { normalizeWhatsAppPhone, openWhatsAppTextMessage } from '../../../services/procurement/purchaseOrderPdf';
import { money, OVERDUE_AFTER_DAYS, REMIND_AFTER_NO_PAYMENT_DAYS, type CustomerRow } from './khataModel';
import { shortReminderText } from './statement';

/** Due for reminder: overdue more than 30 days and no payment in 14 days. One click copies the message. */
export default function RemindersDialog({ open, onClose, rows, onOpen }: { open: boolean; onClose: () => void; rows: CustomerRow[]; onOpen: (id: string) => void }) {
  const copy = async (r: CustomerRow) => {
    try {
      await navigator.clipboard.writeText(shortReminderText(r.name, r.balance, r.oldestOpenDays));
      showAppToast(`Reminder for ${r.name} copied`, 'success');
    } catch {
      showAppToast('Could not copy — your browser blocked the clipboard', 'error');
    }
  };
  return (
    <Modal isOpen={open} onClose={onClose} title="Due for reminder" size="lg">
      <p className="mb-3 text-sm text-fg-muted">
        Customers with an amount older than {OVERDUE_AFTER_DAYS} days and no payment in the last {REMIND_AFTER_NO_PAYMENT_DAYS} days.
      </p>
      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-6 text-center text-sm text-fg-muted">Nobody is due for a reminder.</p>
      ) : (
        <div className="max-h-[60vh] overflow-auto rounded-md border border-border">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                <th>Customer</th><th>Oldest</th><th className="!text-right">Overdue</th><th className="!text-right">Balance</th><th />
              </tr>
            </thead>
            <tbody className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <button type="button" className="font-semibold text-brand hover:underline" onClick={() => { onClose(); onOpen(r.id); }}>{r.name}</button>
                    <div className="text-caption text-fg-subtle">{r.phone || 'No phone'}</div>
                  </td>
                  <td><Badge tone="bad">{r.oldestOpenDays} d</Badge></td>
                  <td className="num text-right">{money(r.overdueAmount)}</td>
                  <td className="num text-right font-semibold">{money(r.balance)}</td>
                  <td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="secondary" onClick={() => void copy(r)}>Copy message</Button>{' '}
                    {normalizeWhatsAppPhone(r.phone) && (
                      <Button size="sm" variant="ghost" onClick={() => openWhatsAppTextMessage(shortReminderText(r.name, r.balance, r.oldestOpenDays), r.phone ?? undefined)}>WhatsApp</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
