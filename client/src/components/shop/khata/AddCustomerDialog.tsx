import React, { useEffect, useRef, useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import { khataApi } from '../../../services/shopApi';
import { normalizePakistanMobileTo92Digits, parsePakistanMobile, PHONE_HELPER_TEXT } from '../../../utils/pakistanMobile';
import { useUnsavedGuard } from '../../../hooks/useUnsavedGuard';

/** + New customer: name, mobile (Pakistan format), company. Uses the existing create call. */
export default function AddCustomerDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void | Promise<void> }) {
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [company, setCompany] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // UAT25 MD-05: likely duplicates (same mobile, or same name) are shown before saving; saving again confirms.
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const dirty = !!(name.trim() || phone.trim() || company.trim());
  const guard = useUnsavedGuard(dirty && !saving); // UAT25 MD-06

  useEffect(() => {
    if (!open) return;
    setName('');
    setPhone('');
    setCompany('');
    setError(null);
    setDuplicate(null);
  }, [open]);
  useEffect(() => setDuplicate(null), [name, phone]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) return setError('Name is required.');
    if (phone.trim()) {
      const p = parsePakistanMobile(phone);
      if (!p.ok) return setError(p.message);
    }
    if (!duplicate) {
      try {
        const digits = phone.trim() ? normalizePakistanMobileTo92Digits(phone.trim()) : null;
        const list: any[] = await khataApi.getCustomers();
        const same = (Array.isArray(list) ? list : []).filter((c) =>
          (digits && normalizePakistanMobileTo92Digits(String(c.contact_no ?? c.contactNo ?? '')) === digits) ||
          String(c.name ?? '').trim().toLowerCase() === name.trim().toLowerCase());
        if (same.length) {
          const names = same.slice(0, 3).map((c) => `${c.name}${c.contact_no ? ` (${c.contact_no})` : ''}`).join(', ');
          return setDuplicate(`Possible duplicate: ${names}${same.length > 3 ? ' and others' : ''} already exists. Press Add customer again to add a separate customer, or Cancel.`);
        }
      } catch { /* the check is advisory; saving still works */ }
    }
    setSaving(true);
    try {
      const created = await khataApi.createCustomer({ name: name.trim(), contactNo: phone.trim() || undefined, companyName: company.trim() || undefined });
      onClose();
      await onCreated(created.id);
    } catch (err: any) {
      setError(err?.message || err?.error || 'Could not add the customer.');
    } finally {
      setSaving(false);
    }
  };

  const soon = 'Not available yet';
  return (
    <Modal isOpen={open} onClose={() => { if (!saving) void guard(onClose); }} title="New customer" size="md" initialFocusRef={nameRef}>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
          Name
          <input ref={nameRef} className="input" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
          <span>Mobile <span className="font-normal text-fg-subtle">optional</span></span>
          <input className="input" inputMode="tel" placeholder="0300 1234567" value={phone} onChange={(e) => setPhone(e.target.value)} />
          <span className="text-caption font-normal text-fg-subtle">{PHONE_HELPER_TEXT}</span>
        </label>
        <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">
          <span>Company <span className="font-normal text-fg-subtle">optional</span></span>
          <input className="input" value={company} onChange={(e) => setCompany(e.target.value)} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2" data-owner="WP-09">
          {['Address', 'CNIC', 'Credit limit', 'Opening balance'].map((l) => (
            <label key={l} className="flex flex-col gap-1 text-meta font-medium text-fg-subtle" title={`${soon}: ${l.toLowerCase()} is not stored for customers.`}>
              {l}
              <input className="input" disabled placeholder={soon} aria-label={l} />
            </label>
          ))}
        </div>
        {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-2.5 text-sm text-danger">{error}</div>}
        {duplicate && <div role="status" data-testid="customer-duplicate" className="rounded-md border border-warning bg-warning-soft p-2.5 text-sm text-fg">{duplicate}</div>}
        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button type="button" variant="secondary" onClick={() => void guard(onClose)} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>Add customer</Button>
        </div>
      </form>
    </Modal>
  );
}
