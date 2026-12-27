import React, { useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import type { KhataLedgerEntry, ShopBankAccount } from '../../../services/shopApi';

export interface KhataPaymentCorrection {
  amount: number;
  bankAccountId: string;
  note?: string;
  allocations?: { debitLedgerId: string; amount: number }[];
}

/**
 * The corrected values of a posted khata payment. It stays applied to the same invoices (amounts scaled to
 * the new total). Saving changes nothing yet: the Corrections dialog shows the effect and posts it.
 */
export default function KhataPaymentCorrectionForm({
  rows,
  depositAccounts,
  initialBankAccountId,
  onCancel,
  onContinue,
}: {
  /** The credit rows of the payment being corrected. */
  rows: KhataLedgerEntry[];
  depositAccounts: ShopBankAccount[];
  initialBankAccountId?: string;
  onCancel: () => void;
  onContinue: (v: KhataPaymentCorrection) => void;
}) {
  const original = Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
  const [amount, setAmount] = useState(original);
  const [bankAccountId, setBankAccountId] = useState(initialBankAccountId ?? depositAccounts[0]?.id ?? '');
  const [note, setNote] = useState('');
  const linked = rows.filter((r) => r.linked_debit_id);
  const valid = amount > 0 && !!bankAccountId;

  const submit = () => {
    let allocations: KhataPaymentCorrection['allocations'];
    if (linked.length > 0 && original > 0) {
      let left = Math.round(amount * 100) / 100;
      allocations = linked.map((r, i) => {
        const share = i === linked.length - 1 ? left : Math.round(((r.amount / original) * amount) * 100) / 100;
        left = Math.round((left - share) * 100) / 100;
        return { debitLedgerId: r.linked_debit_id as string, amount: share };
      });
    }
    onContinue({ amount, bankAccountId, note: note.trim() || undefined, allocations });
  };

  return (
    <Modal isOpen onClose={onCancel} title="Correct khata payment" size="md">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) submit();
        }}
      >
        <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
          Amount received
          <input className="input" type="number" min={0.01} step="0.01" value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
        </label>
        <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
          Deposited to
          <select className="input" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}>
            {depositAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
          Note
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {linked.length > 0 && <p className="text-caption text-fg-subtle">Stays applied to the same {linked.length === 1 ? 'invoice' : `${linked.length} invoices`}.</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={!valid}>
            Continue
          </Button>
        </div>
      </form>
    </Modal>
  );
}
