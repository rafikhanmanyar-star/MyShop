/**
 * Recurring (prototype PAGES.expenses → "recurring"): reminders that never post by themselves. "Post now" opens the
 * Add expense dialog filled in from the reminder, so the amount and the account paid from are confirmed first.
 */
import React, { useCallback, useEffect, useState } from 'react';
import Button from '../../ui/Button';
import Badge from '../../ui/Badge';
import Modal from '../../ui/Modal';
import { expensesApi } from '../../../services/shopApi';
import { useAuth } from '../../../context/AuthContext';
import { localYmd } from '../../../utils/localYmd';
import { showAppToast } from '../../../utils/appToast';
import ExpenseFormModal from './ExpenseFormModal';
import { frequencyLabel, money, recurringApi, ymd, type RecurringExpense } from './expensePageApi';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

const dayMs = 86_400_000;
function dueStatus(next: string): { label: string; tone: 'warn' | 'muted' | 'bad' } {
  const today = new Date(ymd(new Date())).getTime();
  const due = new Date(localYmd(next)).getTime();
  const days = Math.round((due - today) / dayMs);
  if (days < 0) return { label: 'overdue', tone: 'bad' };
  if (days === 0) return { label: 'due today', tone: 'warn' };
  if (days <= 7) return { label: `due in ${days} d`, tone: 'warn' };
  return { label: 'upcoming', tone: 'muted' };
}

export default function ExpenseRecurringTab({ onPosted }: { onPosted?: () => void }) {
  const { user } = useAuth();
  const canCreate = user?.role === 'admin' || user?.role === 'accountant';
  const [rows, setRows] = useState<RecurringExpense[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [posting, setPosting] = useState<RecurringExpense | null>(null);
  const [adding, setAdding] = useState(false);
  // UAT25 MD-06: typed schedule data is not lost silently.
  const [recTouched, setRecTouched] = useState(false);
  const guardRec = useUnsavedGuard(recTouched);
  useEffect(() => { if (adding) setRecTouched(false); }, [adding]);
  const [form, setForm] = useState({ description: '', categoryId: '', amount: '', frequency: 'monthly' as 'weekly' | 'monthly' | 'yearly', nextRunDate: ymd(new Date()) });
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    Promise.all([recurringApi.list(), expensesApi.getCategories(false).catch(() => [])])
      .then(([r, c]) => {
        setRows(Array.isArray(r) ? r : []);
        setCategories(Array.isArray(c) ? c.filter((x:any)=>!x.hidden && x.usable!==false) : []);
      })
      .catch((e) => setError(e?.error || e?.message || 'Could not load recurring expenses.'))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = parseFloat(form.amount);
    if (!form.categoryId || !amount || amount <= 0 || !form.nextRunDate) {
      setError('Category, a positive amount and the next due date are required.');
      return;
    }
    setSaving(true);
    try {
      await recurringApi.create({ categoryId: form.categoryId, amount, frequency: form.frequency, nextRunDate: form.nextRunDate, description: form.description.trim() || undefined });
      showAppToast('Recurring expense added · it reminds you, it never posts by itself', 'success');
      setAdding(false);
      load();
    } catch (err: any) {
      setError(err?.error || err?.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const change=async(r:RecurringExpense,action:'skip'|'edit'|'future')=>{
    const sequence=r.nextRunDate.slice(0,10)
    const reason=action==='skip'?window.prompt('Why skip '+sequence+'?')?.trim():undefined
    if(action==='skip'&&!reason)return
    const amount=action==='skip'?undefined:Number(window.prompt('Amount effective '+sequence,String(r.amount)))
    if(action!=='skip'&&(!amount||amount<=0))return
    const endDay=action==='future'?window.prompt('Last included day (YYYY-MM-DD). Blank keeps current setting.',r.endDay||''):undefined
    if(endDay===null||!window.confirm(action==='skip'?'Skip '+sequence+' without posting?':'Change '+r.amount+' to '+amount+' from '+sequence+(action==='future'?' and future dates':' only')+(endDay?' through '+endDay:'')+'?'))return
    try{await recurringApi.change({id:r.id,date:sequence,reason,action,amount,endDay});load()}
    catch(e:any){setError(e?.response?.data?.error||e.message)}
  }
  const accountOf = (r: RecurringExpense) => categories.find((c) => c.id === r.categoryId)?.accountId;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-fg-muted">New schedules are reminders. Existing automatic schedules keep their saved settings.</span>
        {canCreate && <Button className="ml-auto" onClick={() => { setError(''); setForm((f) => ({ ...f, categoryId: '' })); setAdding(true); }}>+ Add recurring</Button>}
      </div>
      {error && !adding && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{error}</div>}
      <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="expense-recurring">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-sm">
            <thead>
              <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                <th>Expense</th><th>Category</th><th>Every</th><th>Next due</th><th className="!text-right">Usual amount</th><th>Last posted</th><th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
              ) : !rows.length ? (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-fg-muted">No recurring expenses yet. Add rent, salaries or bills to be reminded when they are due.</td></tr>
              ) : rows.map((r) => {
                const st = dueStatus(r.nextRunDate);
                return (
                  <tr key={r.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5">
                    <td className="font-semibold">{r.description || r.payeeName || r.categoryName}<small className="block">{r.autoGenerate?'Automatic':'Reminder'}{r.endDay?' · through '+r.endDay:''}</small></td>
                    <td>{r.categoryName}</td>
                    <td>{frequencyLabel(r.frequency)}</td>
                    <td className="whitespace-nowrap">{localYmd(r.nextRunDate)}</td>
                    <td className="text-right font-mono tabular-nums">{money(r.amount)}</td>
                    <td className="text-fg-subtle">{r.lastGeneratedAt ? localYmd(r.lastGeneratedAt) : '—'}</td>
                    <td><Badge tone={r.ended?'muted':st.tone}>{r.ended?'Complete':st.label}</Badge></td>
                    <td className="whitespace-nowrap text-right">
                      {canCreate && !r.ended && r.nextRunDate.slice(0,10)<=ymd(new Date()) && <Button size="sm" onClick={() => setPosting(r)}>Post now</Button>}{' '}
                      {r.ended?'Ended':canCreate&&<><Button size="sm" variant="ghost" onClick={()=>void change(r,'edit')}>Edit next</Button>
                      <Button size="sm" variant="ghost" onClick={()=>void change(r,'future')}>Edit series</Button>
                      <Button size="sm" variant="ghost" onClick={()=>void change(r,'skip')}>Skip</Button></>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="border-t border-border px-3.5 py-2">
          <span className="text-sm">Skip requires a reason and creates no expense. Saving a due expense advances the schedule once.</span>
        </div>
      </section>

      <ExpenseFormModal
        isOpen={posting != null}
        onClose={() => setPosting(null)}
        prefill={posting ? { paymentAccountId:posting.paymentAccountId, payeeName:posting.payeeName, amount: posting.amount, description: posting.description || posting.categoryName, accountId: accountOf(posting),categoryId:posting.categoryId,dueOccurrence:{id:posting.id,date:posting.nextRunDate.slice(0,10)} } : undefined}
        onSaved={() => { onPosted?.(); load(); }}
      />

      <Modal isOpen={adding} onClose={() => void guardRec(() => setAdding(false))} title="Add recurring expense" size="md">
        <form onSubmit={create} onChange={() => setRecTouched(true)} className="space-y-4 p-1">
          {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{error}</div>}
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">What is it for?</span>
            <input className="input" value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="e.g. Shop rent, electricity bill" />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Category</span>
              <select className="input" value={form.categoryId} onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))} required>
                <option value="">Select a category</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Usual amount</span>
              <input className="input num" type="number" min="0.01" step="0.01" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} required />
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Every</span>
              <select className="input" value={form.frequency} onChange={(e) => setForm((f) => ({ ...f, frequency: e.target.value as 'weekly' | 'monthly' | 'yearly' }))}>
                <option value="weekly">Week</option>
                <option value="monthly">Month</option>
                <option value="yearly">Year</option>
              </select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Next due</span>
              <input className="input" type="date" value={form.nextRunDate} onChange={(e) => setForm((f) => ({ ...f, nextRunDate: e.target.value }))} required />
            </label>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={() => void guardRec(() => setAdding(false))}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Add recurring'}</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
