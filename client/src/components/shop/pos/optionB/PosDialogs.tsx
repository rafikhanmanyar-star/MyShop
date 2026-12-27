/**
 * WP-08 Option B dialogs:
 * - ApprovalDialog: a cashier's sale with a price change or a discount above the limit (Settings › Approvals) needs
 *   the owner's or accountant's password or PIN; the approval covers exactly these lines, once.
 * - PinLock (Ctrl+L): the POS locks to a PIN pad without losing the cart; the next cashier's PIN starts their session.
 */
import React, { useEffect, useRef, useState } from 'react';
import Modal from '../../../ui/Modal';
import Button from '../../../ui/Button';
import { posApi, type PosApprovalReason, type PosLine } from '../../../../services/shopApi';
import { m2 } from './posFormat';
import { useAuth } from '../../../../context/AuthContext';

export function reasonText(r: PosApprovalReason): string {
  if (r.kind === 'priceOverride') return `${r.name ?? 'Item'}: price ${m2(r.price ?? 0)} instead of ${m2(r.listPrice ?? 0)}`;
  return `${r.name ? `${r.name}: ` : 'Whole cart: '}discount ${r.pct}% (limit ${r.limit}%)`;
}

export function ApprovalDialog({ open, reasons, lines, discountTotal, onClose, onApproved }: {
  open: boolean; reasons: PosApprovalReason[]; lines: PosLine[]; discountTotal: number; onClose: () => void; onApproved: (token: string) => void;
}) {
  const [approver, setApprover] = useState('');
  const [secret, setSecret] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setSecret(''); setErr(null); } }, [open]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await posApi.approve({ approver: approver.trim(), secret, items: lines, discountTotal });
      onApproved(r.approvalToken);
    } catch (x: any) {
      setErr(x?.error || x?.message || 'Not approved.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal isOpen={open} onClose={onClose} title="Approval needed" size="sm">
      <form onSubmit={submit} className="grid gap-3" data-testid="pos-approval">
        <ul className="list-disc pl-5 text-sm">{reasons.map((r, i) => <li key={i}>{reasonText(r)}</li>)}</ul>
        <p className="text-caption text-fg-muted">The owner or an accountant approves with their password or PIN. The approval covers exactly these lines, once, and is recorded.</p>
        <label className="grid gap-1 text-sm"><span className="font-medium">Approved by (username)</span><input className="input" autoFocus value={approver} onChange={(e) => setApprover(e.target.value)} autoComplete="off" /></label>
        <label className="grid gap-1 text-sm"><span className="font-medium">Password or PIN</span><input className="input" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" /></label>
        {err && <p role="alert" className="text-sm text-danger">{err}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!approver.trim() || !secret}>Approve and complete</Button>
        </div>
      </form>
    </Modal>
  );
}

export function PinLock({ open, onUnlocked, onCancel }: { open: boolean; onUnlocked: () => void; onCancel: () => void }) {
  const { user, adoptSession } = useAuth();
  const [state, setState] = useState<{ enabled: boolean; users: { id: string; name: string; role: string; locked: boolean }[] } | null>(null);
  const [who, setWho] = useState<string>('');
  const [pin, setPin] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    setPin('');
    setErr(null);
    posApi.pinUsers().then((s) => { setState(s); setWho(s.users.find((u) => u.id !== user?.id)?.id ?? s.users[0]?.id ?? ''); }).catch(() => setState({ enabled: false, users: [] }));
  }, [open, user?.id]);
  useEffect(() => { if (open) pinRef.current?.focus(); }, [open, who]);
  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setErr(null);
    try {
      const r = await posApi.pinSwitch(who, pin);
      if (r.userId === user?.id) { onUnlocked(); return; }
      adoptSession(r);
      onUnlocked();
    } catch (x: any) {
      setPin('');
      setErr(x?.error || x?.message || 'Wrong PIN.');
    }
  };
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[9997] grid place-items-center bg-[var(--scrim)]" role="dialog" aria-label="Switch cashier" data-testid="pos-pin-lock">
      <form onSubmit={submit} className="grid w-[min(380px,92vw)] gap-3 rounded-2xl bg-surface-1 p-6 shadow-lg">
        <h2 className="text-lg font-bold">Switch cashier</h2>
        <p className="text-caption text-fg-muted">The cart is kept. The next cashier enters their PIN.</p>
        {!state ? <p className="text-sm">Loading…</p> : !state.enabled ? (
          <p className="text-sm">PIN switching is off. The owner can turn it on in Settings › POS &amp; receipts; until then, sign out and sign in with a password.</p>
        ) : !state.users.length ? (
          <p className="text-sm">No one has a PIN yet. Set a PIN in Settings › Users (your own), with your password.</p>
        ) : (
          <>
            <label className="grid gap-1 text-sm"><span className="font-medium">Cashier</span>
              <select className="input" value={who} onChange={(e) => setWho(e.target.value)}>
                {state.users.map((u) => <option key={u.id} value={u.id} disabled={u.locked}>{u.name}{u.locked ? ' — locked (sign in with the password)' : ''}</option>)}
              </select>
            </label>
            <input ref={pinRef} className="input text-center font-mono text-2xl tracking-[.5em]" type="password" inputMode="numeric" maxLength={6} aria-label="PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
            <div className="grid grid-cols-3 gap-2">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', '✓'].map((k) => (
                <button key={k} type="button" className="rounded-xl border border-border-strong py-3 font-mono text-lg font-bold hover:border-brand"
                  onClick={() => (k === '⌫' ? setPin((p) => p.slice(0, -1)) : k === '✓' ? void submit() : setPin((p) => (p + k).slice(0, 6)))}>{k}</button>
              ))}
            </div>
          </>
        )}
        {err && <p role="alert" className="text-sm text-danger">{err}</p>}
        {/* Once locked, only a PIN (anyone's, including the current cashier's) opens the POS again. */}
        {(!state || !state.enabled || !state.users.length) && <div className="flex justify-end"><Button type="button" variant="secondary" onClick={onCancel}>Back to the POS</Button></div>}
      </form>
    </div>
  );
}
