import React, { useState, useEffect } from 'react';
import { useSaveBlocked } from '../../../components/shell/reachability';
import { localYmd } from '../../../utils/localYmd';
import Modal from '../../ui/Modal';
import { Unavailable } from '../../../pages/settings/SettingsKit';
import Button from '../../ui/Button';
import { accountingApi, expensesApi, shopApi } from '../../../services/shopApi';
import { createExpenseOfflineFirst } from '../../../services/expenseSyncService';
import { CURRENCY } from '../../../constants';
import { hasFeature } from '../../../config/edition';
import { useAuth } from '../../../context/AuthContext';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

interface ExpenseFormModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved?: () => void;
  /** Optional starting values (e.g. "Post now" on a recurring reminder). The person still confirms and saves. */
  prefill?: { paymentAccountId?: string|null; payeeName?:string|null; amount?: number; description?: string; accountId?: string; categoryId?: string; dueOccurrence?: {id:string;date:string} };
}

const ExpenseFormModal: React.FC<ExpenseFormModalProps> = ({ isOpen, onClose, onSaved, prefill }) => {
  // UAT25 MD-06: anything typed is kept unless the user confirms Discard (Escape, X, outside click, Cancel).
  const [touched, setTouched] = useState(false);
  const guard = useUnsavedGuard(touched);
  useEffect(() => { if (isOpen) setTouched(false); }, [isOpen]);
  const saveBlocked = useSaveBlocked();
  const { user } = useAuth();
  // WP-21 (Simple): cash paid out leaves the open day's drawer, or (owner, with a note) the safe.
  const [photo,setPhoto]=useState<File|null>(null);
  const uploaded=React.useRef<{file:File;url:string}|null>(null);
  const [preview,setPreview]=useState('');
  const submitting=React.useRef(false);
  useEffect(()=>{
    if(!photo || !isOpen){setPreview('');return}
    const url=URL.createObjectURL(photo);setPreview(url);
    return ()=>URL.revokeObjectURL(url);
  },[photo,isOpen]);
  const [fromSafe, setFromSafe] = useState(false);
  const [safeNote, setSafeNote] = useState('');
  const [expenseAccounts, setExpenseAccounts] = useState<{ id: string; name: string; code?: string }[]>([]);
  // UAT26 N-3: an expense account with more than one active category needs the category chosen here.
  const [categories, setCategories] = useState<{ id: string; name: string; accountId: string; isSystem: boolean }[]>([]);
  const [balances,setBalances]=useState<{id:string;code:string;balance:number;available?:boolean}[]>([]);
  const [bankAccounts, setBankAccounts] = useState<{ id: string; name: string; account_type: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [offlineMessage, setOfflineMessage] = useState('');

  const [form, setForm] = useState({
    expenseDate: localYmd(new Date().toISOString()),
    accountId: '', categoryId: '',
    amount: '',
    paymentAccountId: '',
    description: '', payeeName: '',
    referenceNumber: '',
  });

  useEffect(() => {
    if (!isOpen) return;
    let current = true;
    setPhoto(null); uploaded.current=null;
    setLoading(true);
    setFromSafe(false);
    setSafeNote('');
    setBalances([]);
    if(hasFeature('requireSaveKey') && accountingApi.getBankBalances){
      accountingApi.getBankBalances().then(data=>{if(current&&Array.isArray(data))setBalances(data)}).catch(()=>{if(current)setBalances([])});
    }
    setBankAccounts([]);
    setExpenseAccounts([]);
    setCategories([]);
    expensesApi.getCategories().then((list:any)=>{if(current&&Array.isArray(list))setCategories(list.filter((c:any)=>c.isActive!==false&&!c.hidden));}).catch(()=>{});
    setForm({ expenseDate: localYmd(new Date().toISOString()), accountId: '', categoryId: '', amount: '',
      paymentAccountId: '', description: '', payeeName: '', referenceNumber: '' });
    setError('');
    setOfflineMessage('');
    Promise.all([accountingApi.getAccounts(), shopApi.getBankAccounts(true)])
      .then(([accRes, bankRes]) => {
        if (!current) return;
        const accountsRaw = Array.isArray(accRes) ? accRes : (accRes as any)?.data ?? [];
        const expenseAcc = accountsRaw.filter((a: any) => a.expense_visible===true && a.expense_eligible === true && a.type === 'Expense' && a.is_active !== false && a.isActive !== false);
        const banks = Array.isArray(bankRes) ? bankRes : (bankRes as any)?.data ?? [];
        if(!expenseAcc.length)setError('No expense account is approved for entry yet. The owner or accountant can approve one in Settings › Accounting (chart of accounts).');
        else if(!banks.some((b:any)=>b.is_active!==false && b.available!==false))setError('No cash or bank account to pay from. The owner can add one in Settings › Accounting › Cash & Bank Accounts.');
        setExpenseAccounts(
          expenseAcc.map((a: any) => ({ id: a.id, name: a.name, code: a.code }))
        );
        const eligible=banks.filter((b:any)=>b.is_active!==false && b.available!==false &&
          !['11180','11181','11106'].includes(String(b.chart_code)));
        setBankAccounts(eligible);
        setForm((f) => ({
          ...f,
          accountId: (prefill?.accountId && expenseAcc.some((a: any) => a.id === prefill.accountId) ? prefill.accountId : '') ?? '',
          paymentAccountId: prefill?.paymentAccountId
            ? (eligible.some((a:any)=>a.id===prefill.paymentAccountId) ? prefill.paymentAccountId : '')
            : '',
          payeeName:prefill?.payeeName || '',
          ...(prefill?.amount != null ? { amount: String(prefill.amount) } : {}),
          ...(prefill?.description != null ? { description: prefill.description } : {}),
        }));
      })
      .catch((e) => { if (current) setError(e?.response?.data?.error || e?.message || 'Failed to load'); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const payingCash = bankAccounts.find((b) => b.id === form.paymentAccountId)?.account_type === 'Cash';
  // uat.30: counter cash in every edition (Simple: the open day; Network and Cloud: the payer's open shift, or the safe for the owner).
  const counterCash = payingCash;
  const simpleDay = hasFeature('daySummary');

  // The Safe is a separately routed ledger balance. The selected cash
  // mapping must still be valid even when the outflow bypasses the drawer.
  const selectedFunding=balances.filter(b=>b.id===form.paymentAccountId);
  const funding=counterCash && fromSafe?balances.filter(b=>b.code==='11106'):selectedFunding;
  const balance=funding.length===1 && funding[0].balance!=null?Number(funding[0].balance):NaN;
  const accountCategories = categories.filter((c) => c.accountId === form.accountId);
  const needCategory = !prefill?.dueOccurrence && accountCategories.length > 1;
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setOfflineMessage('');
    const amount = parseFloat(form.amount);
    if (!form.expenseDate || !form.accountId || !amount || amount <= 0) {
      setError('Date, expense account, and a positive amount are required.');
      return;
    }
    if (needCategory && !accountCategories.some((c) => c.id === form.categoryId)) {
      setError('This expense head has more than one category. Choose the category.');
      return;
    }
    if (!form.paymentAccountId) {
      setError('Select the bank or cash account to pay from.');
      return;
    }
    if (!bankAccounts.some(b=>b.id===form.paymentAccountId) || selectedFunding.some(b=>b.available===false) || selectedFunding.length>1 || funding.length>1){
      setError('Payment account unavailable. Refresh the account list.');return;
    }
    if (counterCash && fromSafe && safeNote.trim().length < 5) {
      setError('Say why this cash comes from the safe (note, at least 5 characters).');
      return;
    }
    if(submitting.current)return;
    submitting.current=true;
    setSaving(true);
    const payload = {
      expenseDate: form.expenseDate,
      accountId: form.accountId,
      ...(prefill?.dueOccurrence?{categoryId:prefill.categoryId,dueOccurrence:prefill.dueOccurrence}:needCategory?{categoryId:form.categoryId}:{}),
      amount,
      paymentAccountId: form.paymentAccountId,
      description: form.description || undefined,
      ...(form.payeeName.trim() ? { payeeName: form.payeeName.trim() } : {}),
      referenceNumber: form.referenceNumber || undefined,
      ...(counterCash && fromSafe ? { cashSource: { safe: true, note: safeNote.trim() } } : {}),
    };
    try {
      if(photo && uploaded.current?.file!==photo){
        const result=await expensesApi.uploadAttachment(photo,true);
        if(!result?.attachmentUrl)throw Error('Photo not saved. Retry.');
        uploaded.current={file:photo,url:result.attachmentUrl};
      }
      const result = await createExpenseOfflineFirst({...payload,...(photo?{attachmentUrl:uploaded.current!.url}:{})});
      if (result.synced || result.localId) {
        if (result.localId) {
          setOfflineMessage('Saved offline. It will sync when you are back online.');
        }
        setForm({
          expenseDate: localYmd(new Date().toISOString()),
          accountId: '', categoryId: '',
          amount: '',
          paymentAccountId: '',
          description: '', payeeName: '',
          referenceNumber: '',
        });
        setFromSafe(false);
        setSafeNote('');
        onSaved?.();
        if (result.synced && !result.localId) onClose();
      } else {
        setError(result.error ?? 'Failed to save');
      }
    } catch (err: any) {
      setError(err?.error ?? err?.message ?? 'Failed to save');
    } finally {
      submitting.current=false;
      setSaving(false);
    }
  };

  const field = 'block space-y-1.5';
  const lbl = 'text-sm font-medium text-fg';

  return (
    <Modal isOpen={isOpen} onClose={saving?()=>undefined:()=>void guard(onClose)} title="Add expense" size="lg">
      {loading ? (
        <div className="py-12 text-center text-sm text-fg-muted">Loading…</div>
      ) : (
        <form onSubmit={handleSubmit} onChange={() => setTouched(true)} className="space-y-4 p-1">
          {error && (
            <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">
              {error}
            </div>
          )}
          {offlineMessage && (
            <div role="status" className="rounded-md border border-warning bg-warning-soft p-3 text-sm text-warning">
              {offlineMessage}
            </div>
          )}
          <label className={field}>
            <span className={lbl}>What was it for?</span>
            <input
              className="input"
              autoFocus
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              placeholder="e.g. Generator fuel, shopping bags, signboard repair"
            />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={field}>
              <span className={lbl}>Amount ({CURRENCY})</span>
              <input
                className="input num text-lg font-semibold"
                type="number"
                step="0.01"
                min="0.01"
                required
                value={form.amount}
                onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
              />
            </label>
            <label className={field}>
              <span className={lbl}>Category (expense head)</span>
              <select disabled={!!prefill?.dueOccurrence} className="input" value={form.accountId} onChange={(e) => { const accountId = e.target.value; const own = categories.filter((c) => c.accountId === accountId); const preset = own.filter((c) => c.isSystem); setForm((f) => ({ ...f, accountId, categoryId: own.length > 1 && preset.length === 1 ? preset[0].id : '' })); }} required>
                <option value="">Select expense head</option>
                {expenseAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code ? `${a.code} — ${a.name}` : a.name}
                  </option>
                ))}
              </select>
              <span className="block text-caption text-fg-subtle">The ledger head this cost posts to. New categories are added under Expenses → Categories &amp; budgets.</span>
            </label>
            {needCategory && (
              <label className={field}>
                <span className={lbl}>Category</span>
                <select className="input" aria-label="Category" value={form.categoryId} onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))} required>
                  <option value="">Select category</option>
                  {accountCategories.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className={`${field} sm:col-span-1`}>
              <label className={lbl} htmlFor="expense-pay-from">Paid from</label>
              <select disabled={!!prefill?.paymentAccountId} id="expense-pay-from" className="input" value={form.paymentAccountId} onChange={(e) => {setFromSafe(false);setSafeNote('');setForm((f) => ({ ...f, paymentAccountId: e.target.value }))}} required>
                <option value="">Select cash or bank</option>
                {bankAccounts.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.account_type})
                  </option>
                ))}
              </select>
            </div>
            <label className={field}>
              <span className={lbl}>Date</span>
              <input className="input" type="date" required value={form.expenseDate} onChange={(e) => setForm((f) => ({ ...f, expenseDate: e.target.value }))} />
            </label>
            <label className={field}>
              <span className={lbl}>Reference <span className="font-normal text-fg-subtle">optional</span></span>
              <input className="input" value={form.referenceNumber} onChange={(e) => setForm((f) => ({ ...f, referenceNumber: e.target.value }))} placeholder="bill / receipt no." />
            </label>
          </div>
          {hasFeature('requireSaveKey') && <p className="text-sm">
            {counterCash && fromSafe?'Safe':'Selected account'} ledger balance at opening · {Number.isFinite(balance)?balance.toLocaleString(undefined,{minimumFractionDigits:2}):'Unavailable'}
            {Number.isFinite(balance)&&Number(form.amount)>balance&&<strong> · Amount exceeds the displayed balance. Check the source.</strong>}
          </p>}
          {counterCash && <p role="status">{fromSafe ? 'Safe outflow only. Drawer unchanged.' : simpleDay ? 'Cash will leave the drawer.' : 'Cash leaves your open shift\'s drawer, if you have one open.'}</p>}
          {counterCash && (
            <div className="space-y-1.5 rounded-md border border-border bg-surface-2 p-3 text-sm" data-testid="cash-source">
              <label className="flex items-center gap-2">
                <input type="radio" checked={!fromSafe} onChange={() => { setFromSafe(false); setSafeNote(''); }} /> {simpleDay ? 'From the drawer (the open day)' : 'From my open shift\'s drawer'}
              </label>
              {user?.role === 'admin' && (
                <label className="flex items-center gap-2">
                  <input type="radio" checked={fromSafe} onChange={() => setFromSafe(true)} /> From the safe (owner, with a note)
                </label>
              )}
              {fromSafe && (
                <textarea className="input min-h-14 w-full" placeholder="Why from the safe?" aria-label="Why from the safe?" value={safeNote} onChange={(e) => setSafeNote(e.target.value)} />
              )}
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2" data-owner="WP-16">
            <label className={field}>
              <span className={`${lbl} text-fg-muted`}>Paid to <span className="font-normal text-fg-subtle">optional</span></span>
              <input className="input" readOnly={!!prefill?.payeeName} value={form.payeeName} onChange={(e) => setForm((f) => ({ ...f, payeeName: e.target.value }))} placeholder="K-Electric, landlord, a supplier…" />
            </label>
            <div className={field}>
              <span className={`${lbl} block text-fg-muted`}>Receipt photo</span>
              {hasFeature('requireSaveKey') ? <>
                <input type="file" disabled={saving} aria-label="Receipt photo" accept="image/jpeg,image/png" onChange={e=>{
                  const file=e.target.files?.[0];e.target.value='';if(!file)return;
                  if(!['image/jpeg','image/png'].includes(file.type)||file.size>5242880){setError('Choose one JPEG or PNG up to 5 MB.');return}
                  setError('');setPhoto(file);
                }}/>
                {preview && <><img src={preview} alt="Receipt preview" className="max-h-32"/><button disabled={saving} type="button" onClick={()=>{setPhoto(null);uploaded.current=null}}>Remove photo</button></>}
              </> : <span>Unavailable in this edition</span>}
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm text-fg-muted" data-owner="WP-16">
            <input type="checkbox" disabled /> Repeats every month on this date (add it under Expenses → Recurring)
          </label>
          <Unavailable owner="WP-16" className="block">Set up repeats under Expenses → Recurring.</Unavailable>
          <div className="flex justify-end gap-3 border-t border-border pt-3">
            <Button type="button" variant="secondary" disabled={saving} onClick={() => void guard(onClose)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || !!saveBlocked} title={saveBlocked ?? undefined} kbd="Enter">
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
};

export default ExpenseFormModal;
