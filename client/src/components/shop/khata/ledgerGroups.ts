/** Groups the lines of one multi-invoice payment into a single ledger row (details expand under it). */
import type { KhataLedgerEntry } from '../../../services/shopApi';
import { roundMoney, type LedgerLine } from './khataModel';

export type LedgerRow =
  | { kind: 'line'; line: LedgerLine }
  | { kind: 'payment'; key: string; lines: LedgerLine[]; total: number; running: number; first: KhataLedgerEntry };

const groupKey = (e: KhataLedgerEntry): string | null => {
  if (e.type !== 'credit' || !e.linked_debit_id || e.order_id) return null;
  if (e.payment_group_id) return `g:${e.payment_group_id}`;
  return e.note?.includes('Invoices:') ? `n:${e.customer_id}|${e.created_at}|${e.note}` : null;
};

export function groupLedger(lines: LedgerLine[]): LedgerRow[] {
  const out: LedgerRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = groupKey(lines[i].entry);
    let j = i + 1;
    if (key) while (j < lines.length && groupKey(lines[j].entry) === key) j += 1;
    if (!key || j - i < 2) {
      out.push({ kind: 'line', line: lines[i] });
      i += 1;
      continue;
    }
    const group = lines.slice(i, j);
    out.push({
      kind: 'payment',
      key: `${key}|${group[0].entry.id}`,
      lines: group,
      total: roundMoney(group.reduce((s, l) => s + l.credit, 0)),
      running: group[group.length - 1].running,
      first: group[0].entry,
    });
    i = j;
  }
  return out;
}
