/** The Expenses list table (prototype PAGES.expenses, tab "Expenses"). Rows saved offline come first. */
import React from 'react';
import {expensesApi} from '../../../services/shopApi';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import { localYmd } from '../../../utils/localYmd';
import { money } from './expensePageApi';

export function formatPaymentMethod(pm: string | undefined) {
  if (!pm) return '—';
  const u = String(pm).toUpperCase();
  if (u === 'CASH') return 'Cash';
  if (u === 'BANK') return 'Bank';
  if (u === 'OTHER') return 'Other';
  return pm;
}

function status(row: any): { label: string; tone: 'ok' | 'warn' | 'muted' | 'info' | 'bad' } {
  if (row._pending) return { label: 'Saved offline', tone: 'warn' };
  switch (row.correctionStatus) {
    case 'reversed': return { label: 'Reversed', tone: 'bad' };
    case 'corrected': return { label: 'Corrected', tone: 'muted' };
    case 'correction': return { label: `Corrected entry${row.referenceNumber ? ` ${row.referenceNumber}` : ''}`, tone: 'info' };
    case 'reversal': return { label: `Reversal${row.referenceNumber ? ` ${row.referenceNumber}` : ''}`, tone: 'info' };
    default: return { label: 'Posted', tone: 'ok' };
  }
}

interface Props {
  rows: any[];
  header?:(i:number,title:string)=>React.ReactNode;
  scroll?:React.ComponentProps<'div'>;
  recordedTotal?:number;
  loading: boolean;
  canCorrect: boolean;
  onCorrect: (id: string, action: 'edit' | 'reverse') => void;
  footer: React.ReactNode;
}

function ReceiptPhoto({id}:{id:string}) {
  const [src,setSrc]=React.useState(''),[failed,setFailed]=React.useState(false);
  const [visible,show]=React.useState(false);
  React.useEffect(()=>{
    if(!visible)return;
    let alive=true, url='';
    setFailed(false);
    expensesApi.receipt(id).then(blob=>{
      if(alive){url=URL.createObjectURL(blob);setSrc(url)}
    }).catch(()=>{if(alive)setFailed(true)});
    return ()=>{alive=false;if(url)URL.revokeObjectURL(url);setSrc('')};
  },[visible,id])
  return <><button type="button" className="underline print:hidden" aria-expanded={visible} onClick={()=>show(!visible)}>{visible?'Hide receipt':'View receipt'}</button>
    {visible && (failed?<span role="alert">Receipt unavailable</span>:src?<img alt="Expense receipt" className="max-w-56" src={src}/>:<span>Loading…</span>)}</>;
}
export default function ExpenseListTable({ rows, loading, canCorrect, onCorrect, footer, header, scroll, recordedTotal }: Props) {
  const total = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  const cols = canCorrect ? 8 : 7;
  return (
    <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="expense-list">
      <div className="overflow-x-auto" {...scroll}>
        <table className="w-full min-w-[860px] border-collapse text-sm">
          <thead className="sticky top-0 z-10 bg-surface-1">
            <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
              {['Date','Ref','What','Category → head','Paid from','Amount','Status'].map((name,i)=>
                <th key={name} className={i===5?'!text-right':''}>{header?header(i,name):name}</th>)}
              {canCorrect && <th><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={cols} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
            ) : !rows.length ? (
              <tr><td colSpan={cols} className="px-4 py-10 text-center text-fg-muted">No expenses match the filters.</td></tr>
            ) : rows.map((row) => {
              const st = status(row);
              const head = row.expenseAccountCode ? `${row.expenseAccountCode} — ${row.expenseAccountName || ''}` : row.expenseAccountName;
              const open = !row._pending && (!row.correctionStatus || row.correctionStatus === 'correction');
              return (
                <tr data-register-row key={row.id} className={`[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2 ${row._pending ? '[&_td]:bg-warning-soft' : ''}`}>
                  <td className="whitespace-nowrap text-fg-muted">{localYmd(row.expenseDate)}</td>
                  <td className="whitespace-nowrap text-fg-subtle">{row.referenceNumber || '—'}{row.recurringId ? ' ↻' : ''}</td>
                  <td className="max-w-[280px]">
                    <div className="truncate font-semibold" title={row.description ?? ''}>{row.description || '—'}</div>{row.payeeName && <small>Paid to {row.payeeName}</small>}
                    {(row.payeeName || row.vendorName) && <div className="truncate text-caption text-fg-subtle">{row.payeeName || row.vendorName}</div>}
                  </td>
                  <td>
                    {row.categoryName && row.categoryName !== '—' ? <Badge tone="brand">{row.categoryName}</Badge> : <span className="text-fg-subtle">—</span>}
                    {head && head !== '—' && <div className="text-caption text-fg-subtle">{head}</div>}
                  </td>
                  <td className="text-fg-muted">{row.cashSource==='safe'?'Cash in Safe':row.paymentAccountName || formatPaymentMethod(row.paymentMethod)} {row.attachmentUrl?.startsWith('/uploads/expense/.r8-') && <ReceiptPhoto id={row.id}/>}</td>
                  <td className="whitespace-nowrap text-right font-mono font-semibold tabular-nums">{money(Number(row.amount))}</td>
                  <td><Badge tone={st.tone}>{st.label}</Badge></td>
                  {canCorrect && (
                    <td className="whitespace-nowrap text-right">
                      {open && (
                        <>
                          <Button size="sm" variant="ghost" title="Edit — posts a reversal and a corrected expense" aria-label={`Edit expense ${row.referenceNumber ?? ''}`} onClick={() => onCorrect(row.id, 'edit')}>Edit</Button>{' '}
                          <Button size="sm" variant="ghost" title="Reverse this expense" aria-label={`Reverse expense ${row.referenceNumber ?? ''}`} onClick={() => onCorrect(row.id, 'reverse')}>Reverse</Button>
                        </>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          {!loading && rows.length > 0 && (
            <tfoot>
              <tr className="[&_td]:bg-surface-2 [&_td]:px-3.5 [&_td]:py-2.5 [&_td]:font-semibold">
                <td colSpan={5} className="text-right">Recorded total · excludes pending</td>
                <td className="text-right font-mono tabular-nums">{money(recordedTotal??total)}</td>
                <td colSpan={canCorrect ? 2 : 1} />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {footer}
    </section>
  );
}
