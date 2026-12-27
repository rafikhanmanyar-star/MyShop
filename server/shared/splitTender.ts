/** SPLIT-01. Only for new checkout requests. Never reinterpret old sales or signed correction rows. */
type Tender = {
  method?: string; type?: string; amount: number; grossTender?: number;
  confirmedAmount?: number; capturedAmount?: number;
};
const kind = (t: Tender) => String(t.method ?? t.type ?? '').trim().toLowerCase();
const electronic = new Set(['online','card','card_collected','bank','bank transfer','mobile','mobile wallet']);

function cents(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) throw Error('Check split payment amounts.');
  const n = Number(value) * 100;
  if (!Number.isSafeInteger(Math.round(n)) || n < 0 || Math.abs(n - Math.round(n)) > 0.000001)
    throw Error('Check split payment amounts and currency precision.');
  return Math.round(n);
}

/**
 * Return allocated details or null for untouched payment paths. The submitted receipt remains gross.
 * For persisted details amount is the actual applied amount and grossTender is receipt evidence only.
 */
export function allocateSplit<T extends Tender>(details: T[], total: number, paid: number, change: number): T[] | null {
  if (details.length < 2 || total < 0 || !details.some(p => electronic.has(kind(p)))) return null;
  if (details.some(p => /khata|^credit$/.test(kind(p)))) return null; // existing full-Khata rule
  const due = cents(total);
  let noncash = 0, cash = 0;
  for (const p of details) {
    const amount = cents(p.amount);
    if (kind(p) === 'cash') {
      cash += amount;
    } else {
      if (!electronic.has(kind(p))) throw Error('Check the split payment method.');
      for (const confirmed of [p.capturedAmount, p.confirmedAmount]) {
        if (confirmed !== undefined && cents(confirmed) !== amount)
          throw Error('Confirmed payment differs from the split. Stop and reconcile it before retrying. Do not charge again.');
      }
      noncash += amount;
    }
  }
  if (noncash > due) throw Error('Noncash payments exceed the sale total. Do not return card funds as cash.');
  if (!details.some(p => kind(p) === 'cash')) return null;
  if (cash + noncash < due) throw Error('Please add payment covering the sale total.');
  const tendered = cents(paid), returned = cents(change);
  if (tendered !== due + returned) throw Error('Check the tendered total and change.');
  const netInput = cash + noncash === due && returned > 0;
  if (netInput && details.filter(p => kind(p) === 'cash').length !== 1)
    throw Error('Cannot identify the original cash tender.');
  if (!netInput && cash + noncash !== tendered) throw Error('Split amounts do not match the tendered total.');
  let cashDue = due - noncash;
  return details.map(p => {
    const amount = cents(p.amount);
    if (kind(p) !== 'cash') return {...p, method: String(p.method ?? p.type).trim(), amount: amount / 100};
    const applied = Math.min(cashDue, amount);
    cashDue -= applied;
    const gross = amount + (netInput ? returned : 0);
    if (p.grossTender !== undefined && cents(p.grossTender) !== gross) throw Error('Check the original cash tender.');
    return {...p, method: 'Cash', amount: applied / 100, grossTender: gross / 100};
  });
}

export function receiptAmount(t: Tender) {
  return kind(t) === 'cash' && t.amount >= 0 ? t.grossTender ?? t.amount : t.amount;
}

// Revalidate receipt-only metadata against the persisted financial fields, including on reprint.
// Older receipts already carry gross amounts. Signed corrections never use positive receipt metadata.
export function receiptPayments(details: Tender[], total:number, paid:number, change:number) {
  if (details.some(p=>p.grossTender !== undefined) && total >= 0) {
    const applied=details.reduce((sum,p)=>sum+cents(p.amount),0);
    const gross=details.reduce((sum,p)=>{
      if (p.grossTender !== undefined && (kind(p)!=='cash' || cents(p.grossTender)<cents(p.amount)))
        throw Error('Invalid original cash tender.');
      return sum+cents(receiptAmount(p));
    },0);
    if (applied!==cents(total) || gross!==cents(paid) || gross-applied!==cents(change))
      throw Error('Receipt tender conflicts with the recorded sale. Review before printing.');
  }
  return details.map((p:Tender & {reference?:string})=>({
    method:p.method ?? p.type ?? 'Cash',amount:receiptAmount(p),reference:p.reference
  }));
}
