/**
 * WP-08 Option B customer card (F6): walk-in by default; search by name or phone inline, pick with ↑/↓ + Enter;
 * "+ New customer" opens the existing registration dialog. Shows the khata balance of the chosen customer.
 */
import React, { useEffect, useRef, useState } from 'react';
import { usePOS } from '../../../../context/POSContext';
import { ContactsApiRepository } from '../../../../services/api/repositories/contactsApi';
import type { Contact } from '../../../../types';
import { m2 } from './posFormat';
import Kbd from './Kbd';

interface Props { open: boolean; onOpen: () => void; onClose: () => void; balance: number | null }

export default function CustomerCard({ open, onOpen, onClose, balance }: Props) {
  const { customer, setCustomer, setIsCustomerModalOpen } = usePOS();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Contact[]>([]);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => input.current?.focus(), 0);
    let cancel = false;
    const t = setTimeout(() => {
      new ContactsApiRepository().findAll(q.trim() || undefined).then((d) => { if (!cancel) { setRows((d ?? []).slice(0, 8)); setSel(0); } }).catch(() => undefined);
    }, q.trim() ? 250 : 0);
    return () => { cancel = true; clearTimeout(t); };
  }, [open, q]);

  const pick = (c: Contact) => {
    setCustomer({ id: c.id, name: c.name, phone: c.contactNo || '', loyaltyMemberId: null, points: 0, creditLimit: 0, balance: 0, tier: 'Standard' });
    setQ('');
    onClose();
  };

  if (open) {
    return (
      <div className="flex flex-col gap-2 border-b border-border px-3.5 py-3" data-testid="pos-customer-picker">
        <input ref={input} className="input" placeholder="Name or phone…" aria-label="Find a customer" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(rows.length - 1, s + 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
            if (e.key === 'Enter' && rows[sel]) { e.preventDefault(); pick(rows[sel]); }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
          }} />
        <div className="grid max-h-56 gap-1 overflow-auto">
          {rows.map((c, i) => (
            <button key={c.id} type="button" onClick={() => pick(c)} className={`flex justify-between rounded-lg border px-3 py-2 text-left text-sm ${i === sel ? 'border-brand bg-brand-soft' : 'border-border hover:bg-surface-2'}`}>
              <span className="font-semibold">{c.name} <span className="font-medium text-fg-subtle">{c.contactNo}</span></span>
            </button>
          ))}
          {!rows.length && <span className="text-caption text-fg-subtle">No customer found.</span>}
        </div>
        <div className="flex gap-1.5">
          <button type="button" className="rounded-lg px-2.5 py-1 text-caption font-semibold text-fg-muted hover:bg-surface-3" onClick={onClose}>Cancel</button>
          <button type="button" className="ml-auto rounded-lg border border-border-strong px-2.5 py-1 text-caption font-semibold" onClick={() => { onClose(); setIsCustomerModalOpen(true); }}>+ New customer</button>
        </div>
      </div>
    );
  }
  const named = customer && customer.id !== 'walk-in';
  return (
    <div className="flex items-center gap-2.5 border-b border-border px-3.5 py-3" data-testid="pos-customer">
      <div className="grid size-9 place-items-center rounded-[10px] bg-surface-3 font-bold text-fg-muted">{named ? customer!.name.split(' ').map((w) => w[0]).join('').slice(0, 2) : 'W'}</div>
      <div className="min-w-0">
        <div className="truncate font-bold">{named ? customer!.name : 'Walk-in customer'}</div>
        <div className="truncate text-caption text-fg-subtle">{named ? customer!.phone || '—' : 'No khata, no points'}</div>
      </div>
      {named ? (
        <>
          <div className="ml-auto text-right"><div className="text-caption text-fg-subtle">Khata</div><div className="font-mono font-bold text-warning">{balance == null ? '—' : m2(balance)}</div></div>
          <button type="button" aria-label="Remove customer" className="rounded-lg px-2 py-1 text-fg-muted hover:bg-surface-3" onClick={() => setCustomer(null)}>✕</button>
        </>
      ) : (
        <button type="button" className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-border-strong px-2.5 py-1 text-caption font-semibold" onClick={onOpen}>Choose <Kbd>F6</Kbd></button>
      )}
    </div>
  );
}
