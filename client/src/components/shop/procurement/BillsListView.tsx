import {useRegister,printRegister,downloadCsv} from '../../reports/RegisterControls'
/** Purchase bills tab: search, status chips, Import / New bill, and the bills table with row actions. */
import React, { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import Badge from '../../ui/Badge';
import { NotYet, TABLE_CARD, TD_ROW, TH_ROW } from './purchasesUi';
import {
  BILL_FILTERS,
  billBalance,
  billDateYmd,
  billDueYmd,
  billMatchesFilter,
  billMatchesSearch,
  billNumber,
  billPaid,
  billStatus,
  billTotal,
  isDraft,
  money,
  overdueDays,
  shortDate,
  type BillFilter,
} from './purchasesModel';



export interface BillsListViewProps {
  bills: any[];
  canExport?: boolean;
  loading: boolean;
  supplierName: (b: any) => string;
  filter: BillFilter;
  onFilterChange: (f: BillFilter) => void;
  onNewBill: () => void;
  canPay: (b: any) => boolean;
  onContinue: (id: string) => void;
  onDelete: (id: string) => void;
  onPay: (b: any) => void;
  onView: (id: string) => void;
  onEdit: (id: string) => void;
  onReverse: (id: string) => void;
  onShare: (id: string) => void;
  sharingId: string | null;
}

export default function BillsListView(p: BillsListViewProps) {
  const [sort,setSort] = useState('recent');
  const [q, setQ] = useState('');

  const shown = useMemo(
    () => p.bills.filter((b) => billMatchesFilter(b, p.filter) && billMatchesSearch(b, q, p.supplierName(b))).sort((a,b)=>{
      if(sort==="value") return billTotal(b)-billTotal(a)||String(b.id).localeCompare(String(a.id));
      if(sort==="due") return (billDueYmd(a)||"~").localeCompare(billDueYmd(b)||"~")||String(b.id).localeCompare(String(a.id));
      return billDateYmd(b).localeCompare(billDateYmd(a)) * (sort==="recent"?1:-1)||String(b.id).localeCompare(String(a.id));
    }),
    [p.bills, p.filter, q, sort, p.supplierName]
  );
  const fields=(b:any)=>[billNumber(b),billDateYmd(b),p.supplierName(b),billTotal(b),billPaid(b),billBalance(b),billDueYmd(b)||'',billStatus(b).label]
  const register=useRegister(shown,fields,JSON.stringify([p.filter,q,sort]))
  const rows=register.visible
  const documents=()=>[['Bill','Date','Supplier','Amount','Paid','Balance','Due','Status'],...register.all.map(b=>fields(b).map(x=>String(x??'')))]
  const total=shown.reduce((acc,b)=>acc+billBalance(b),0)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input h-9 w-full sm:w-[260px]"
          placeholder="Bill no, supplier, amount…"
          aria-label="Search purchase bills"
          onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();setQ('')}}}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select aria-label="Sort bills" className="input w-auto" value={sort} onChange={e=>{register.resetSort();setSort(e.target.value)}}>
          <option value="recent">Latest bill date</option><option value="old">Earliest bill date</option>
          <option value="due">Due date first</option><option value="value">Largest amount</option>
        </select>
        <button type="button" disabled={!shown.length} onClick={()=>printRegister('Purchase bills · PKR',documents())}>Print bills</button>
        {p.canExport && <button type="button" disabled={!shown.length} onClick={()=>downloadCsv('purchase-bills.csv',documents())}>Export bills</button>}
        <button type="button" onClick={()=>{setSort('recent');setQ('');register.resetSort();p.onFilterChange(BILL_FILTERS[0].id)}}>Reset filters</button>
        {BILL_FILTERS.map((f) => (
          <Chip key={f.id} selected={p.filter === f.id} onToggle={() => p.onFilterChange(f.id)}>
            {f.label}
          </Chip>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" disabled title="Not available yet: import a bill from Excel">
            Import
          </Button>
          <Button onClick={p.onNewBill}>
            <Plus aria-hidden className="size-4" />
            New bill
          </Button>
        </div>
      </div>
      <NotYet owner="WP-15" className="-mt-1 self-end">importing a bill from Excel</NotYet>

      <p className="text-xs text-fg-muted">Bill date records the supplier document. Due date is the payment deadline. A dash means no deadline was recorded.</p>
      <section className={TABLE_CARD} data-testid="purchase-bills-list">
        <div {...register.scroll} aria-label="Purchase bill results">
          <table className="w-full min-w-[920px] border-collapse text-sm">
            <thead className="sticky top-0 z-10 bg-surface-1">
              <tr className={TH_ROW}>
                <th>{register.header(0,'Bill')}</th>
                <th>{register.header(1,'Date')}</th>
                <th>{register.header(2,'Supplier')}</th>
                <th className="!text-right">{register.header(3,'Amount')}</th>
                <th className="!text-right">{register.header(4,'Paid')}</th>
                <th className="!text-right">{register.header(5,'Balance')}</th>
                <th>{register.header(6,'Due')}</th>
                <th>{register.header(7,'Status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {p.loading && p.bills.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-10 text-center text-fg-muted">Loading purchase bills…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-10 text-center text-fg-muted">{p.bills.length ? 'Nothing here.' : 'No purchase bills yet. Start with New bill.'}</td></tr>
              ) : (
                rows.map((b) => {
                  const st = billStatus(b);
                  const bal = billBalance(b);
                  const od = overdueDays(b);
                  const open = !b.correction_status || b.correction_status === 'correction';
                  const no = billNumber(b);
                  return (
                    <tr data-register-row key={b.id} className={TD_ROW} data-testid="bill-row">
                      <td className="font-semibold"><button type="button" className="underline" onClick={()=>p.onView(b.id)}>#{no}</button></td>
                      <td className="whitespace-nowrap text-fg-muted">{shortDate(billDateYmd(b))}</td>
                      <td>{p.supplierName(b)}</td>
                      <td className="text-right font-mono tabular-nums">{money(billTotal(b))}</td>
                      <td className="text-right font-mono tabular-nums text-fg-muted">{money(billPaid(b))}</td>
                      <td className={`text-right font-mono tabular-nums ${bal > 0 ? 'font-semibold' : 'text-fg-muted'}`}>{money(bal)}</td>
                      <td className="whitespace-nowrap">
                        {billDueYmd(b) ? (
                          <span className={od != null ? 'font-semibold text-danger' : 'text-fg-muted'}>
                            {shortDate(billDueYmd(b))}
                            {od != null && <span className="ml-1">· {od}d late</span>}
                          </span>
                        ) : (
                          <span className="text-fg-subtle">—</span>
                        )}
                      </td>
                      <td><Badge tone={st.tone}>{st.label}</Badge></td>
                      <td className="whitespace-nowrap text-right">
                        <span className="inline-flex items-center gap-1">
                          {isDraft(b) ? (
                            <>
                              <Button size="sm" onClick={() => p.onContinue(b.id)}>Continue</Button>
                              <Button size="sm" variant="ghost" onClick={() => p.onDelete(b.id)}>Delete</Button>
                            </>
                          ) : (
                            <>
                              {p.canPay(b) && <Button size="sm" onClick={() => p.onPay(b)}>Pay</Button>}
                              <Button size="sm" variant="ghost" onClick={() => p.onView(b.id)}>View</Button>
                              {open && (
                                <>
                                  <Button size="sm" variant="ghost" onClick={() => p.onEdit(b.id)} aria-label={`Edit bill ${no}`}>Edit</Button>
                                  <Button size="sm" variant="ghost" onClick={() => p.onReverse(b.id)} aria-label={`Reverse bill ${no}`}>Reverse</Button>
                                </>
                              )}
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!!p.sharingId}
                                loading={p.sharingId === b.id}
                                onClick={() => p.onShare(b.id)}
                                title="Share the bill as a PDF on WhatsApp"
                              >
                                Share
                              </Button>
                            </>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <p role="status" className="px-4 py-2 text-sm">{shown.length} bills · Balance PKR {money(total)}</p>
      </section>
    </div>
  );
}
