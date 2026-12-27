import type {ReportQueryResult} from './reportQueryRunner.js';

type Receipt = {
  grand_total: string | number;
  payment_method: string;
  payment_details: unknown;
  correction_status: string | null;
  change_due: number | string | null;
};
type Allocation = { method?: string; type?: string; amount?: string | number };
type Bucket = { receipts: number; retained: number; credit: number; cod: number; unknown: number; refunds: number };
const empty = (): Bucket => ({receipts:0, retained:0, credit:0, cod:0, unknown:0, refunds:0});

function cents(raw: unknown) {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || !String(raw).trim()) return NaN;
  const value = Number(raw) * 100;
  return Math.abs(value - Math.round(value)) < 1e-6 && Number.isSafeInteger(Math.round(value)) ? Math.round(value) : NaN;
}

function label(name: string) {
  const value = name.trim();
  if (/^(credit|khata|khata \/ credit)$/i.test(value)) return 'Khata';
  if (/^cash$/i.test(value)) return 'Cash';
  if (/^card(_collected)?$/i.test(value)) return 'Card';
  return value;
}

// Amount on a persisted split is already retained. grossTender is receipt evidence only.
// A gross split is usable only if documented change explains the full difference
// and can be returned from the cash leg. Never apportion it by array position.
function allocate(receipt: Receipt, total: number): Map<string,number> | undefined {
  if (receipt.payment_method === 'Hybrid COD') return new Map([['Hybrid COD',total]]);
  const details = receipt.payment_details;
  if (!Array.isArray(details) || !details.length) {
    if (/^(khata|credit|khata \/ credit)$/i.test(receipt.payment_method)) return new Map([['Khata',total]]);
    return;
  }
  const amounts = new Map<string,number>();
  let sum = 0;
  for (const item of details as Allocation[]) {
    const raw = item?.method || item?.type;
    if (typeof raw !== 'string' || !raw.trim()) return;
    const method = label(raw);
    const amount = cents(item.amount);
    if (!Number.isFinite(amount) || (total < 0 ? amount > 0 : amount < 0)) return;
    amounts.set(method,(amounts.get(method) ?? 0) + amount);
    sum += amount;
  }
  if (sum === total) return amounts;
  const cash = amounts.get('Cash');
  const change = cents(receipt.change_due);
  if (cash !== undefined && total >= 0 && change > 0 && sum - total === change && cash >= change) {
    amounts.set('Cash', cash - change);
    return amounts;
  }
}

export function tenderSummary(sales: Receipt[], returns: {refund_method:string;total_return_amount:number|string}[]):ReportQueryResult {
  const methods = new Map<string,Bucket>();
  const all = empty();
  function bucket(name:string) {
    if (!methods.has(name)) methods.set(name,empty());
    return methods.get(name)!;
  }
  for (const receipt of sales) {
    const total = cents(receipt.grand_total);
    if (!Number.isFinite(total)) throw Error('Invalid invoice amount');
    const ticket = receipt.correction_status === 'reversal' ? 0 : 1;
    all.receipts += ticket;
    const amounts = allocate(receipt,total);
    if (!amounts) {
      const missing = bucket('Allocation unavailable');
      missing.receipts += ticket;
      missing.unknown += total;
      all.unknown += total;
      continue;
    }
    for (const [method,amount] of amounts) {
      if (!amount && amounts.size > 1) continue;
      const b = bucket(method);
      const field = method==='Khata' ? 'credit' : method==='Hybrid COD' ? 'cod' : 'retained';
      b.receipts += ticket;
      b[field] += amount;
      all[field] += amount;
    }
  }
  for (const refund of returns) {
    const amount = cents(refund.total_return_amount);
    if (!Number.isFinite(amount)) throw Error('Invalid refund amount');
    bucket(label(refund.refund_method || 'Unspecified refund')).refunds += amount;
    all.refunds += amount;
  }
  const line = (name:string,b:Bucket) => [name,b.receipts,b.retained/100,b.credit/100,b.cod/100,b.unknown/100,b.refunds/100];
  const rows = [...methods.keys()].sort().map(name=>line(name,methods.get(name)!));
  if(rows.length) rows.push(line('All receipts',all));
  return { columns:['Tender','Distinct receipts','Retained PKR','Credit PKR','COD invoiced PKR','Unallocated PKR','Refunds PKR'],
    rows,rowKinds:rows.map((_,i)=>i===rows.length-1?'total':'detail'),total:rows.length,notes:['Receipts can use multiple tenders. All receipts counts each invoice once. Retained amounts already exclude change. Refunds use the return date. COD shows full invoice values. Collections and drawer receipts are separate.'] };
}
