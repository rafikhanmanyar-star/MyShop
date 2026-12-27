/** New / edit expense category: name and the ledger head (an existing expense account) it posts to. */
import React, { useEffect, useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import { Unavailable } from '../../../pages/settings/SettingsKit';
import { expensesApi } from '../../../services/shopApi';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

interface Props {
  open: boolean;
  category: { id: string; name: string; accountId: string } | null;
  heads: { id: string; name: string; code?: string }[];
  onClose: () => void;
  onSaved: (name: string) => void;
}

export default function ExpenseCategoryModal({ open, category, heads, onClose, onSaved }: Props) {
  const [form, setForm] = useState({ name: '', accountId: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  const guard = useUnsavedGuard(touched && !saving); // UAT25 MD-06

  useEffect(() => {
    if (!open) return;
    setError('');
    setTouched(false);
    setForm(category ? { name: category.name, accountId: category.accountId } : { name: '', accountId: heads[0]?.id ?? '' });
  }, [open, category, heads]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.accountId) {
      setError('Name and ledger head are required.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (category) await expensesApi.updateCategory(category.id, { name: form.name.trim(), accountId: form.accountId });
      else await expensesApi.createCategory({ name: form.name.trim(), accountId: form.accountId });
      onSaved(form.name.trim());
    } catch (err: any) {
      setError(err?.response?.data?.error || err?.error || err?.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={() => void guard(onClose)} title={category ? 'Edit category' : 'New expense category'} size="md">
      <form onSubmit={save} onChange={() => setTouched(true)} className="space-y-4 p-1">
        {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{error}</div>}
        <label className="block space-y-1.5">
          <span className="text-sm font-medium text-fg">Name</span>
          <input className="input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Marketing & printing" autoFocus required />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">Ledger head</span>
            <select className="input" value={form.accountId} onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value }))} required>
              <option value="">Select an expense head</option>
              {heads.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} — ${a.name}` : a.name}</option>)}
            </select>
            <Unavailable owner="WP-16" className="block">Not available yet: create a new head from here (add it in Accounting first)</Unavailable>
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">Monthly budget <span className="text-fg-subtle">optional</span></span>
            <input className="input" disabled placeholder="0" aria-describedby="cat-budget-na" />
            <Unavailable owner="WP-16" className="block"><span id="cat-budget-na">Not available yet: category budgets</span></Unavailable>
          </label>
        </div>
        <p className="rounded-md bg-surface-2 p-3 text-caption text-fg-muted">
          Categories are shop-wide. Each one maps to one ledger head so the profit and loss and the reports group expenses the same way you enter them.
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={() => void guard(onClose)}>Cancel</Button>
          <Button type="submit" disabled={saving}>{saving ? 'Saving…' : category ? 'Save' : 'Create category'}</Button>
        </div>
      </form>
    </Modal>
  );
}
