/**
 * Expenses tab (prototype PAGES.expenses → "Expenses"): search, month chips (this month, last month, all, pick range),
 * category filter (plus account and method), Export, "+ Add expense · N". Edit / Reverse per row use the corrections
 * dialog (posted expenses are corrected, never deleted). Expenses saved offline show first until they sync.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { accountingApi, expensesApi } from '../../../services/shopApi';
import { getAllPending, processQueue } from '../../../services/expenseSyncService';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import ExpenseFormModal from './ExpenseFormModal';
import CorrectionDialog from '../../corrections/CorrectionDialog';
import { localYmd } from '../../../utils/localYmd';
import ExpenseCorrectionForm, { type ExpenseCorrectionValues } from './ExpenseCorrectionForm';
import ExpenseListTable, { formatPaymentMethod } from './ExpenseListTable';
import { monthRange } from './expensePageApi';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../../context/AuthContext';

import {RegisterSearch,useRegister,printRegister} from '../../reports/RegisterControls'
import {readExpenses} from './readExpenses'
type Period = 'this' | 'last' | 'all' | 'range';

/** `openAddSignal` > 0 opens the Add expense form (command palette "Add expense", or N on the page). */
const ExpensesTab: React.FC<{ refreshKey: number; openAddSignal?: number; onChanged?: () => void }> = ({ refreshKey, openAddSignal = 0, onChanged }) => {
  const { user } = useAuth();
  // Posted expenses are corrected (reverse, or edit = reversal + corrected expense), never deleted.
  const canCorrect = user?.role === 'admin' || user?.role === 'accountant';
  const [correction, setCorrection] = useState<{ id: string; action: 'edit' | 'reverse'; edited?: unknown; reason?: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; reason: string; initial: ExpenseCorrectionValues } | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const c = searchParams.get('correct');
    if (!c) return;
    const [entity, id] = c.split(':');
    if (entity === 'expense' && id) setCorrection({ id, action: 'reverse' });
    searchParams.delete('correct');
    setSearchParams(searchParams, { replace: true });
  }, [searchParams, setSearchParams]);
  const [data, setData] = useState<{ rows: any[]; total: number }>({ rows: [], total: 0 });
  const [pendingItems, setPendingItems] = useState<any[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filterApply, setFilterApply] = useState(0);
  const [showAdd, setShowAdd] = useState(false);
  useEffect(() => {
    if (openAddSignal > 0) setShowAdd(true);
  }, [openAddSignal]);
  const [period, setPeriod] = useState<Period>('this');
  const [filters, setFilters] = useState(() => ({
    fromDate: monthRange(0).from,
    toDate: monthRange(0).to,
    categoryId: '',
    accountId: '',
    paymentMethod: '',
    search: '',
  }));
  const [categories, setCategories] = useState<any[]>([]);
  const [coaExpense, setCoaExpense] = useState<{ id: string; name: string; code?: string }[]>([]);

  const choosePeriod = (p: Period) => {
    setPeriod(p);
    if (p === 'range') return;
    const r = p === 'this' ? monthRange(0) : p === 'last' ? monthRange(-1) : { from: '', to: '' };
    setFilters((f) => ({ ...f, fromDate: r.from, toDate: r.to }));
  };

  const sequence=React.useRef(0);
  const [failed,setFailed]=useState(false);
  const invalid=Boolean(filters.fromDate&&filters.toDate&&filters.fromDate>filters.toDate);
  const resetFilters=()=>{
    register.resetSort()
    const r=monthRange(0);
    setPeriod('this');
    setFilters({search:'',fromDate:r.from,toDate:r.to,categoryId:'',accountId:'',paymentMethod:''});
  };
  const load = useCallback(() => {
    const version=++sequence.current;
    setData({rows:[],total:0});
    setFailed(false);
    if(invalid){setLoading(false);return;}
    setLoading(true);
    const readPages=async()=>{
      const data=await readExpenses({
        fromDate:filters.fromDate||undefined,toDate:filters.toDate||undefined,
        categoryId:filters.categoryId||undefined,accountId:filters.accountId||undefined,
        paymentMethod:filters.paymentMethod||undefined,search:filters.search||undefined,
      },()=>version===sequence.current)
      if(version===sequence.current)setData(data)
    }
    void readPages()
      .catch(()=>{if(version===sequence.current)setFailed(true)})
      .finally(()=>{if(version===sequence.current)setLoading(false)});
    getAllPending().then(items=>{if(version===sequence.current)setPendingItems(items)}).catch(()=>{});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, filterApply]);

  useEffect(() => {
    load();
    return ()=>{sequence.current++};
  }, [load, refreshKey]);

  useEffect(() => {
    Promise.all([expensesApi.getCategories(false), accountingApi.getAccounts()]).then(([c, acc]) => {
      setCategories(Array.isArray(c) ? c : []);
      const raw = Array.isArray(acc) ? acc : [];
      setCoaExpense(raw.filter((a: any) => a.type === 'Expense').map((a: any) => ({ id: a.id, name: a.name, code: a.code })));
    }).catch(() => {});
  }, []);

  const handleSyncNow = () => {
    setSyncing(true);
    processQueue()
      .then(() => load())
      .finally(() => setSyncing(false));
  };

  const pendingRows = pendingItems.map((p) => ({
    id: p.localId,
    _pending: true,
    expenseDate: p.payload.expenseDate,
    categoryName: '—',
    expenseAccountName: '—',
    amount: p.payload.amount,
    paymentMethod: p.payload.paymentMethod,
    description: p.payload.description ?? '—',
    referenceNumber: p.payload.referenceNumber,
  }));

  const register=useRegister<any>(data.rows,r=>[localYmd(r.expenseDate),r.referenceNumber,r.description,r.categoryName,
    formatPaymentMethod(r.paymentMethod),Number(r.amount),r.correctionStatus||'Recorded'],JSON.stringify(filters))
  const exportCsv = (print=false) => {
    const headers = ['Date', 'Category', 'Account', 'Amount', 'Payment method', 'Description', 'Reference','State','ID','Payee'];
    const allRows = [
      ...pendingItems.map((p) => ({
        expenseDate: p.payload.expenseDate,
        categoryName: '',
        expenseAccountName: '',
        amount: p.payload.amount,
        paymentMethod: p.payload.paymentMethod,
        description: p.payload.description,
        referenceNumber: p.payload.referenceNumber,
        pendingId:p.localId,
      })),
      ...register.all,
    ];
    const rows = allRows.map((r: any) => [
      localYmd(r.expenseDate),
      r.categoryName ?? '',
      r.expenseAccountName ?? '',
      r.amount,
      formatPaymentMethod(r.paymentMethod),
      r.description ?? '',
      r.referenceNumber ?? '',r.pendingId?'Pending sync':r.correctionStatus||'Recorded',r.pendingId||r.id,r.payeeName||r.vendorName||'',
    ]);
    if(print)return printRegister('Expenses · '+(filters.fromDate||'Start')+' – '+(filters.toDate||'Today')+' · PKR · '+data.total+' recorded · '+pendingRows.length+' pending', [headers,...rows])
    const csv = [headers.join(','), ...rows.map((r) => r.map((c) => `"${(typeof c==="string"&&/^\s*[=+@-]/.test(c)?"'":"")+String(c??"").replace(/"/g,'""')}"`).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `expenses-${localYmd(new Date().toISOString())}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const allCount=data.total+pendingRows.length
  const selectClass = 'input h-9 w-auto min-w-[150px]';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <RegisterSearch name="expenses" value={filters.search} change={search=>setFilters(f=>({...f,search}))}/>
        <Chip selected={period === 'this'} onToggle={() => choosePeriod('this')}>{monthRange(0).label}</Chip>
        <Chip selected={period === 'last'} onToggle={() => choosePeriod('last')}>{monthRange(-1).label}</Chip>
        <Chip selected={period === 'all'} onToggle={() => choosePeriod('all')}>All</Chip>
        <Chip selected={period === 'range'} onToggle={() => choosePeriod('range')}>Pick range</Chip>
        <select aria-label="Category" value={filters.categoryId} onChange={(e) => setFilters((f) => ({ ...f, categoryId: e.target.value }))} className={selectClass}>
          <option value="">All categories</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select aria-label="Expense account" value={filters.accountId} onChange={(e) => setFilters((f) => ({ ...f, accountId: e.target.value }))} className={selectClass}>
          <option value="">All ledger heads</option>
          {coaExpense.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} — ${a.name}` : a.name}</option>)}
        </select>
        <select aria-label="Payment method" value={filters.paymentMethod} onChange={(e) => setFilters((f) => ({ ...f, paymentMethod: e.target.value }))} className={selectClass}>
          <option value="">All methods</option>
          <option value="CASH">Cash</option>
          <option value="BANK">Bank</option>
          <option value="OTHER">Other</option>
        </select>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" onClick={resetFilters}>Reset filters</Button>
          <Button disabled={invalid||failed||loading} variant="secondary" onClick={()=>exportCsv()}>Export CSV</Button>
          <Button disabled={invalid||failed||loading||!allCount} variant="secondary" onClick={()=>exportCsv(true)}>Print expenses</Button>
          <Button onClick={() => setShowAdd(true)} kbd="N">+ Add expense</Button>
        </div>
      </div>

      {period === 'range' && (
        <div className="flex flex-wrap items-center gap-2 rounded-[12px] border border-border bg-surface-2 px-3 py-2 text-sm">
          <span className="text-fg-muted">From</span>
          <input type="date" aria-label="From date" className="input h-9 w-auto" value={filters.fromDate} onChange={(e) => setFilters((f) => ({ ...f, fromDate: e.target.value }))} />
          <span className="text-fg-muted">to</span>
          <input type="date" aria-label="To date" className="input h-9 w-auto" value={filters.toDate} onChange={(e) => setFilters((f) => ({ ...f, toDate: e.target.value }))} />
          <Button size="sm" variant="secondary" onClick={() => { setFilterApply((x) => x + 1); }}>Apply</Button>
        </div>
      )}

      <ExpenseFormModal
        isOpen={showAdd}
        onClose={() => setShowAdd(false)}
        onSaved={() => {
          setFilterApply((x) => x + 1);
          onChanged?.();
        }}
      />

      {pendingItems.length > 0 && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-warning bg-warning-soft px-4 py-3 text-sm">
          <span className="font-medium text-warning">{pendingItems.length} expense(s) saved offline. They will sync when you are back online.</span>
          <Button size="sm" variant="secondary" onClick={handleSyncNow} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync now'}</Button>
        </div>
      )}

      {invalid?<p role="alert">Start date must be on or before the end date.</p>:failed?
        <p role="alert">Expenses unavailable. <button className="underline" onClick={load}>Retry</button></p>:
      <ExpenseListTable
        rows={[...pendingRows, ...register.visible]} header={register.header} scroll={register.scroll} recordedTotal={data.rows.reduce((s,r)=>s+Number(r.amount),0)}
        loading={loading}
        canCorrect={canCorrect}
        onCorrect={(id, action) => setCorrection({ id, action })}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 text-sm text-fg-muted">
            <span>
              {data.total} expense(s)
              {pendingItems.length > 0 && ` · ${pendingItems.length} waiting to sync`}
            </span>

          </div>
        }
      />}
      {correction && (
        <CorrectionDialog
          open
          entity="expense"
          id={correction.id}
          initialAction={correction.action}
          edited={correction.edited}
          initialReason={correction.reason}
          onContinueEdit={(reason) => {
            const row = data.rows.find((r) => r.id === correction.id);
            if (!row) return;
            setEditing({
              id: row.id,
              reason,
              initial: { expenseDate: localYmd(row.expenseDate), amount: Number(row.amount), taxAmount: Number(row.taxAmount) || 0, description: row.description ?? '' },
            });
          }}
          onClose={() => setCorrection(null)}
          onDone={() => { load(); onChanged?.(); }}
        />
      )}
      {editing && (
        <ExpenseCorrectionForm
          initial={editing.initial}
          onCancel={() => setEditing(null)}
          onContinue={(v) => {
            setCorrection({ id: editing.id, action: 'edit', reason: editing.reason, edited: v });
            setEditing(null);
          }}
        />
      )}
    </div>
  );
};

export default ExpensesTab;
