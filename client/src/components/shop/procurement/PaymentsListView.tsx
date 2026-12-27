import { RegisterOptions,RegisterSearch,useRegister,printRegister } from '../../reports/RegisterControls'
/** Payments tab: supplier payments with period chips and Edit / Reverse / WhatsApp confirmation per row. */
import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import Badge from '../../ui/Badge';
import { TABLE_CARD, TD_ROW, TH_ROW } from './purchasesUi';
import { money, num, paymentDateYmd, paymentInPeriod, shortDate, type PaymentPeriod } from './purchasesModel';

export interface PaymentsListViewProps {
  payments: any[];
  loading: boolean;
  supplierName: (p: any) => string;
  accountLabel: (p: any) => string | undefined;
  onRecord: () => void;
  onEdit: (id: string) => void;
  onReverse: (id: string) => void;
  onConfirm: (p: any) => void;
}

const PERIODS: { id: PaymentPeriod; label: string }[] = [
  { id: 'month', label: 'This month' },
  { id: 'last', label: 'Last month' },
  { id: 'all', label: 'All' },
];

export default function PaymentsListView(p: PaymentsListViewProps) {
  const [period, setPeriod] = useState<PaymentPeriod>('month');
  const [search, setSearch] = useState('');
  const [source,setSource]=useState('')
  const [from,setFrom]=useState('')
  const [to,setTo]=useState('')
  const sources=[...new Set(p.payments.map(x=>p.accountLabel(x)??x.payment_method).filter(Boolean))].sort()
  const query = search.trim().replace(/^#/, '').toLowerCase();
  const fields = (x: any) => [paymentDateYmd(x), p.supplierName(x), p.accountLabel(x) ?? x.payment_method,
    x.reference, x.allocated_bill_numbers, x.correction_status, x.id];
  const filtered = p.payments.filter(x => paymentInPeriod(x, period) &&
    (!source||fields(x)[2]===source) && (!from||paymentDateYmd(x)>=from) && (!to||paymentDateYmd(x)<=to) &&
    (!query || fields(x).some(value => String(value ?? '').toLowerCase().includes(query))));
  const register=useRegister(filtered,x=>[...fields(x),num(x.amount)],JSON.stringify([period,query,source,from,to]))
  const shown=register.all
  function exportPayments() {
    function cell(value: unknown) {
      const text = String(value ?? '').replace(/"/g, '""');
      return /^(?:\s*[=+@-]|[\t\r\n])/.test(text) ? `"'${text}"` : /[",\n\r]/.test(text) ? `"${text}"` : text;
    }
    const rows = ['Date,Supplier,Paid from,Reference,Against,Correction,ID,Amount',
      ...shown.map(x => [...fields(x).map(cell), num(x.amount)].join(','))];
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    link.download = 'supplier-payments-' + period + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const total = shown.reduce((a, x) => a + num(x.amount), 0);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {PERIODS.map((x) => (
          <Chip key={x.id} selected={period === x.id} onToggle={() => {setPeriod(x.id);setFrom('');setTo('')}}>
            {x.label}
          </Chip>
        ))}
        <RegisterSearch name="payments" value={search} change={setSearch} hint="Supplier, bill, reference or source"/>
        <button type="button" onClick={()=>{setPeriod('month');setSearch('');setSource('');setFrom('');setTo('');register.resetSort()}}>Reset filters</button>
        <Button disabled={p.loading||!shown.length} onClick={()=>printRegister('Supplier payments · '+shown.length+' · '+money(total),
          [['Date','Supplier','Paid from','Reference','Against','Correction','ID','Amount (PKR)'],...shown.map(x=>[...fields(x),num(x.amount)])])}>Print payments</Button>
        <Button disabled={p.loading || !shown.length} onClick={exportPayments}>Export payments</Button>
        <Button className="ml-auto" onClick={p.onRecord} title="Pick an unpaid bill to pay">
          <Plus aria-hidden className="size-4" />
          Record payment
        </Button>
        <RegisterOptions>
          <label>Paid from <select className="input" value={source} onChange={e=>setSource(e.target.value)}>
            <option value="">All sources</option>{sources.map(v=><option key={v}>{v}</option>)}
          </select></label>
          <label>From <input className="input" type="date" value={from} onChange={e=>{setPeriod('all');setFrom(e.target.value)}}/></label>
          <label>To <input className="input" type="date" value={to} onChange={e=>{setPeriod('all');setTo(e.target.value)}}/></label>
        </RegisterOptions>
      </div>
      {from&&to&&from>to&&<p role="alert">Check the payment date range.</p>}
      <section className={TABLE_CARD} data-testid="supplier-payments-list">
        <div {...register.scroll}>
          <table className="w-full min-w-[820px] border-collapse text-sm">
            <thead className="sticky top-0 z-10 bg-surface-1">
              <tr className={TH_ROW}>
                {['Date','Supplier','Paid from','Ref','Against','Amount'].map((label,i)=>
                  <th key={label} className={i===5?'!text-right':''}>{register.header(i===5?7:i,label)}</th>)}
                <th />
              </tr>
            </thead>
            <tbody>
              {p.loading && p.payments.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-10 text-center text-fg-muted">Loading payments…</td></tr>
              ) : shown.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-10 text-center text-fg-muted">{query ? 'No matching payments in this period.' : 'No payments in this period.'}</td></tr>
              ) : (
                register.visible.map((x) => {
                  const open = !x.correction_status || x.correction_status === 'correction';
                  const amt = num(x.amount);
                  return (
                    <tr data-register-row key={x.id} className={TD_ROW}>
                      <td className="whitespace-nowrap text-fg-muted">{shortDate(paymentDateYmd(x))}</td>
                      <td>{p.supplierName(x)}</td>
                      <td>{p.accountLabel(x) ?? String(x.payment_method ?? '—')}</td>
                      <td className="font-mono text-caption text-fg-subtle">{String(x.reference ?? '').trim() || '—'}</td>
                      <td>{String(x.allocated_bill_numbers ?? '').trim() || '—'}</td>
                      <td className={`text-right font-mono tabular-nums ${amt < 0 ? 'text-danger' : ''}`}>{money(amt)}</td>
                      <td className="whitespace-nowrap text-right">
                        <span className="inline-flex items-center gap-1">
                          {x.correction_status === 'reversed' && <Badge tone="muted">Reversed</Badge>}
                          {x.correction_status === 'reversal' && <Badge tone="info">Reversal</Badge>}
                          <Button size="sm" variant="ghost" disabled title="Not available yet: printing a payment voucher" data-owner="WP-15">
                            Voucher
                          </Button>
                          {open && (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => p.onEdit(x.id)}>Edit</Button>
                              <Button size="sm" variant="ghost" onClick={() => p.onReverse(x.id)}>Reverse</Button>
                            </>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => p.onConfirm(x)} title="Send a payment confirmation on WhatsApp">
                            WhatsApp
                          </Button>
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            {shown.length > 0 && (
              <tfoot className="sticky bottom-0">
                <tr className="[&_td]:bg-surface-2 [&_td]:px-3.5 [&_td]:py-2.5 [&_td]:font-semibold">
                  <td colSpan={5}>{shown.length} payment{shown.length === 1 ? '' : 's'}</td>
                  <td className="text-right font-mono tabular-nums">{money(total)}</td>
                  <td />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>
    </div>
  );
}
