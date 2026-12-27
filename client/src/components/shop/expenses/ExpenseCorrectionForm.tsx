import React, { useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';

export interface ExpenseCorrectionValues {
  expenseDate: string;
  amount: number;
  taxAmount: number;
  description: string;
}

/**
 * The corrected values of a posted expense. Saving does not change the expense: the Corrections dialog
 * then shows the exact effect and posts a reversal plus the corrected expense.
 */
export default function ExpenseCorrectionForm({
  initial,
  onCancel,
  onContinue,
}: {
  initial: ExpenseCorrectionValues;
  onCancel: () => void;
  onContinue: (v: ExpenseCorrectionValues) => void;
}) {
  const [v, setV] = useState(initial);
  const valid = v.amount > 0 && v.taxAmount >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(v.expenseDate);
  return (
    <Modal isOpen onClose={onCancel} title="Correct expense" size="md">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onContinue(v);
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
            Date
            <input className="input" type="date" value={v.expenseDate} onChange={(e) => setV({ ...v, expenseDate: e.target.value })} />
          </label>
          <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
            Amount
            <input className="input" type="number" min={0.01} step="0.01" value={v.amount} onChange={(e) => setV({ ...v, amount: Number(e.target.value) })} />
          </label>
          <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
            Tax
            <input className="input" type="number" min={0} step="0.01" value={v.taxAmount} onChange={(e) => setV({ ...v, taxAmount: Number(e.target.value) })} />
          </label>
        </div>
        <label className="flex flex-col gap-[5px] text-meta font-medium text-fg-muted">
          Description
          <input className="input" value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} />
        </label>
        <p className="text-caption text-fg-subtle">The original stays on record. The next step shows exactly what changes before anything is posted.</p>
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
