import React from 'react';
import Select from '../../ui/Select';
import { formatPayFromAccountLabel, type PayFromAccountOption } from '../../../utils/payFromAccounts';

export type PaymentStatus = 'Credit' | 'Paid' | 'Partial';

export interface PaymentSelectorProps {
  value: PaymentStatus;
  onChange: (v: PaymentStatus) => void;
  paidAmount: number;
  onPaidAmountChange: (n: number) => void;
  totalAmount: number;
  chartAccountId: string;
  onChartAccountChange: (id: string) => void;
  payFromAccounts: PayFromAccountOption[];
  disabled?: boolean;
}

const segments: { id: PaymentStatus; label: string }[] = [
  { id: 'Credit', label: 'On account' },
  { id: 'Partial', label: 'Part now' },
  { id: 'Paid', label: 'Paid in full' },
];

/** Bill page side panel: pay now (none / part / all) and the account it comes from. */
export default function PaymentSelector({
  value,
  onChange,
  paidAmount,
  onPaidAmountChange,
  totalAmount,
  chartAccountId,
  onChartAccountChange,
  payFromAccounts,
  disabled,
}: PaymentSelectorProps) {
  const showPayFrom = value === 'Paid' || value === 'Partial';
  return (
    <div className="flex flex-col gap-2.5" data-procurement-barcode-ignore>
      <div role="radiogroup" aria-label="Pay now" className="grid grid-cols-3 gap-0.5 rounded-md border border-border bg-surface-2 p-0.5">
        {segments.map((s) => (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={value === s.id}
            disabled={disabled}
            onClick={() => onChange(s.id)}
            className={`rounded-sm px-1.5 py-1.5 text-xs font-semibold disabled:opacity-50 ${
              value === s.id ? 'bg-surface-1 text-fg shadow-card' : 'text-fg-muted hover:text-fg'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>
      {value === 'Partial' && (
        <label className="flex items-center justify-between gap-2 text-sm text-fg-muted">
          Pay now
          <input
            type="number"
            step="0.01"
            min={0}
            value={paidAmount || ''}
            onChange={(e) => onPaidAmountChange(parseFloat(e.target.value) || 0)}
            aria-label="Amount paid"
            className="input h-8 w-28 text-right font-mono tabular-nums"
          />
        </label>
      )}
      {value === 'Paid' && (
        <div className="flex items-center justify-between gap-2 text-sm text-fg-muted">
          Pay now <span className="font-mono tabular-nums text-fg">{totalAmount.toLocaleString()}</span>
        </div>
      )}
      {showPayFrom && (
        <label className="flex flex-col gap-1 text-sm text-fg-muted">
          From
          {payFromAccounts.length > 0 ? (
            <Select value={chartAccountId} onChange={(e) => onChartAccountChange(e.target.value)} className="w-full" disabled={disabled} aria-label="Pay from">
              <option value="">Select account…</option>
              {payFromAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {formatPayFromAccountLabel(acc)}
                </option>
              ))}
            </Select>
          ) : (
            <span className="text-caption text-fg-subtle">Add a cash or bank account in Settings → Chart of Accounts.</span>
          )}
        </label>
      )}
    </div>
  );
}
