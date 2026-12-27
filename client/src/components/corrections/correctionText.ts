/** Wording for the Corrections dialog (prototype v11 `entryDlg`, ENTRY_EFFECTS). No WP numbers in UI copy. */
import type { CorrectionAction, CorrectionEntity } from '../../services/correctionsApi';

export const KIND_LABEL: Record<CorrectionEntity, string> = {
  purchase_bill: 'Purchase bill',
  sale: 'Sale',
  supplier_payment: 'Supplier payment',
  expense: 'Expense',
  khata_entry: 'Khata entry',
  khata_payment: 'Khata payment',
  sales_return: 'Sales return',
};

/** What a correction of each kind can touch, shown before the exact figures load (ENTRY_EFFECTS). */
export const KIND_EFFECTS: Record<CorrectionEntity, string[]> = {
  purchase_bill: ['Stock on hand for each line', 'Supplier balance (payables)', 'Inventory value and cost of goods'],
  sale: ['Stock on hand for each line', 'Cash / bank / khata balance', 'Sales, COGS and profit for the day', 'Shift totals and Z-slip'],
  supplier_payment: ['Supplier balance', 'Cash / bank account balance'],
  expense: ['Cash / bank account balance', 'Expense totals and profit'],
  khata_entry: ['Customer balance and aging', 'Accounts receivable'],
  khata_payment: ['Customer balance', 'Cash / bank account balance'],
  sales_return: ['Stock on hand', 'Cash / khata balance', 'Sales and profit'],
};

/** Kinds that can be edited (edit = reversal + corrected entry); the others reverse only. */
export const EDITABLE: Record<CorrectionEntity, boolean> = {
  purchase_bill: true,
  supplier_payment: true,
  expense: true,
  khata_payment: true,
  khata_entry: false,
  sale: false,
  sales_return: false,
};

/**
 * Kinds whose Edit is shown but unavailable, with the server's own reason (409 EDIT_NOT_AVAILABLE): a sale is
 * edited in the POS sale editor, which is not built yet. The dialog offers no path to it.
 */
export const EDIT_UNAVAILABLE: Partial<Record<CorrectionEntity, string>> = {
  sale: 'Editing a sale arrives with the POS sale editor. Reverse the sale and sell again, or use a partial return.',
  sales_return: 'Editing a sale arrives with the POS sale editor. Reverse the sale and sell again, or use a partial return.',
};

/**
 * Refusals that need a person to look at the books (the data does not fit what the engine can undo exactly);
 * the dialog labels them so, above the server's precise reason.
 */
export const MANUAL_REVIEW = new Set(['SPLIT_KHATA_LEGACY', 'RETURN_KHATA_MISMATCH', 'SALE_BATCH_REVERSED', 'NO_STOCK_RECORD', 'BANK_ACCOUNT_AMBIGUOUS']);

/** The sale dialog's third choice (prototype `c-network-admin-sale-return`): hands over to a Sales Return. */
export const PARTIAL_RETURN_OPTION = {
  title: 'Partial return instead',
  detail: 'Use a Sales Return when only some items came back. Keeps the sale.',
};

export function optionText(action: CorrectionAction, ref: string): { title: string; detail: string } {
  return action === 'edit'
    ? {
        title: 'Edit this entry',
        detail: `Opens it for changes. Because it is already posted, saving creates a reversal plus a corrected entry (${ref}-A) in one step. Only the difference hits stock and balances. Numbers and history stay.`,
      }
    : {
        title: 'Reverse (cancel) this entry',
        detail: 'Creates a reversing entry dated today that undoes every effect. The original stays visible, marked Reversed, with a link to the reversal.',
      };
}

export const AUDIT_ACTION: Record<string, string> = {
  reversed: 'Reversed',
  corrected: 'Corrected',
  reversal_posted: 'Reversal posted',
  correction_posted: 'Corrected entry posted',
  correction_requested: 'Correction requested',
  request_rejected: 'Request rejected',
  request_expired: 'Request could not be applied',
  approval_failed: 'Approval attempt failed',
  legacy_refused: 'Refused (screen out of date)',
};

export function fmtMoney(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return `${n < 0 ? '−' : ''}Rs ${s}`;
}

export function fmtQty(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 3 })}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "23 Sep" (prototype style); the year is added when it is not the current one. */
export function fmtDate(ymdOrIso: string): string {
  const d = new Date(ymdOrIso.length === 10 ? `${ymdOrIso}T12:00:00` : ymdOrIso);
  if (Number.isNaN(d.getTime())) return ymdOrIso;
  const y = d.getFullYear() === new Date().getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${y}`;
}

export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${fmtDate(iso)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
