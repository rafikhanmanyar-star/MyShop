/** Pay one supplier bill (amount, date, pay-from account, notes), then share options. Layout only. */
import React, { useEffect, useState } from 'react';
import { Share2 } from 'lucide-react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import { CURRENCY } from '../../../constants';
import { formatPayFromAccountLabel, type PayFromAccountOption } from '../../../utils/payFromAccounts';
import { billNumber, money, num } from './purchasesModel';
import CashSourcePicker, { type CashSourceChoice } from '../../corrections/CashSourcePicker';
import { useAuth } from '../../../context/AuthContext';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

/** Drawer cash (Cash on Hand, Petty Cash): paying a supplier from it goes through a drawer or the safe (WP-21-D7). */
export const isDrawerCashAccount = (acc?: PayFromAccountOption | null) =>
  acc?.funding_type === 'Cash';

export interface QuickPayForm {
  amount: number;
  paymentDate: string;
  chartAccountId: string;
  notes: string;
  /** The drawer or the safe the cash leaves (cash accounts only). */
  cashSource?: CashSourceChoice;
}

export interface QuickPayDialogProps {
  bill: any | null;
  done: boolean;
  vendorName: string;
  form: QuickPayForm;
  onFormChange: (f: QuickPayForm) => void;
  payFromAccounts: PayFromAccountOption[];
  paying: boolean;
  sharing: boolean;
  onClose: () => void;
  onSubmit: () => void;
  onShareBill: () => void;
  onSendConfirmation: () => void;
}

export default function QuickPayDialog(p: QuickPayDialogProps) {
  const bal = num(p.bill?.balance_due);
  // UAT25 MD-06: edits are not lost silently; untouched or saved dialogs close at once.
  const [touched, setTouched] = useState(false);
  useEffect(() => setTouched(false), [p.bill?.id]);
  const guard = useUnsavedGuard(touched && !p.done && !p.paying);
  const set = (patch: Partial<QuickPayForm>) => { setTouched(true); p.onFormChange({ ...p.form, ...patch }); };
  const { user } = useAuth();
  const payAcc = p.payFromAccounts.find((a) => a.id === p.form.chartAccountId) ?? null;
  const cashAcc = isDrawerCashAccount(payAcc);
  const field = 'flex flex-col gap-1 text-caption font-medium text-fg-muted';
  return (
    <Modal
      isOpen={!!p.bill}
      onClose={() => { if (!p.paying) void guard(p.onClose); }}
      title={p.done ? 'Payment recorded' : `Pay supplier · ${p.vendorName}`}
      size="md"
    >
      {p.bill && !p.done && (
        <div className="flex flex-col gap-3.5 text-sm">
          <p className="rounded-md border border-border bg-surface-2 px-3 py-2 text-fg-muted">
            Bill <b className="text-fg">#{billNumber(p.bill)}</b> · balance <b className="font-mono text-fg">{CURRENCY} {money(bal)}</b>
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field} htmlFor="quick-pay-amount">
              Amount ({CURRENCY})
              <input
                id="quick-pay-amount"
                type="number"
                step="0.01"
                min="0.01"
                max={bal}
                value={p.form.amount || ''}
                onChange={(e) => set({ amount: parseFloat(e.target.value) || 0 })}
                className="input h-11 text-right font-mono text-lg tabular-nums"
                autoFocus
              />
            </label>
            <label className={field} htmlFor="quick-pay-account">
              Pay from
              {p.payFromAccounts.length > 0 ? (
                <select id="quick-pay-account" value={p.form.chartAccountId} onChange={(e) => set({ chartAccountId: e.target.value,cashSource:undefined })} className="input h-11" required>
                  <option value="">Select cash or bank account…</option>
                  {p.payFromAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>{formatPayFromAccountLabel(acc)}</option>
                  ))}
                </select>
              ) : (
                <span className="rounded-md bg-warning-soft px-3 py-2 text-caption text-warning">
                  No cash or bank accounts found. Add one under Settings → Chart of Accounts.
                </span>
              )}
            </label>
            <label className={field} htmlFor="quick-pay-date">
              Date
              <span className="text-xs">Defaults to bill date. Confirm the actual payment date.</span>
              <input id="quick-pay-date" type="date" value={p.form.paymentDate} onChange={(e) => set({ paymentDate: e.target.value })} className="input h-9" />
            </label>
            <label className={field} htmlFor="quick-pay-notes">
              Notes
              <input id="quick-pay-notes" value={p.form.notes} onChange={(e) => set({ notes: e.target.value })} className="input h-9" placeholder="Cheque / TRX no., memo" />
            </label>
          </div>
          {payAcc && <p role="status" data-testid="quick-pay-source">{!cashAcc ? `Paid from ${payAcc.name}. No drawer outflow.`
            : p.form.cashSource?.safe ? 'Paid from Cash in Safe (owner note required). Drawer unchanged.' : 'Cash leaves the drawer on payment.'}</p>}
          {cashAcc && (
            <CashSourcePicker value={p.form.cashSource ?? null} onChange={(v) => set({ cashSource: v })} isOwner={user?.role === 'admin'} userId={user?.id} defaultLabel="My open drawer (or the open day)" />
          )}
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button type="button" variant="secondary" disabled={p.paying} onClick={() => void guard(p.onClose)}>Cancel</Button>
            <Button type="button" size="lg" loading={p.paying} disabled={p.paying || !payAcc || !p.form.paymentDate || !!(!cashAcc && p.form.cashSource)} onClick={p.onSubmit}>
              Record payment
            </Button>
          </div>
        </div>
      )}
      {p.done && (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-fg-muted">
            Payment saved and the bill is updated. Share the bill as a PDF, or send the supplier a payment confirmation on WhatsApp
            (uses the mobile number saved for the supplier).
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button type="button" className="flex-1" disabled={p.sharing} onClick={p.onShareBill}>
              <Share2 aria-hidden className="size-4" />
              Share bill (PDF)
            </Button>
            <Button type="button" variant="secondary" className="flex-1" onClick={p.onSendConfirmation}>
              <Share2 aria-hidden className="size-4" />
              Send payment confirmation
            </Button>
          </div>
          <Button type="button" variant="secondary" onClick={p.onClose}>Done</Button>
        </div>
      )}
    </Modal>
  );
}
