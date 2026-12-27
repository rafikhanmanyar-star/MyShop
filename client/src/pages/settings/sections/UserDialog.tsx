import React, { useEffect, useState } from 'react';
import Modal from '../../../components/ui/Modal';
import Button from '../../../components/ui/Button';
import { useToast } from '../../../components/ui/Toast';
import { useConfirm } from '../../../components/ui/ConfirmDialog';
import { posApi, shopUserApi } from '../../../services/shopApi';
import { Field } from '../SettingsKit';
import { hasFeature } from '../../../config/edition';

export interface ShopUserRow {
  id: string;
  username: string;
  name: string;
  email?: string | null;
  role: string;
  is_active: boolean;
  /** WP-21 (Simple): a cashier the owner allowed to open and close the day. */
  day_control?: boolean;
}

export const ROLE_LABEL: Record<string, string> = { admin: 'Owner', accountant: 'Accountant', pos_cashier: 'Cashier' };

/** Add / edit a user (today's user modal, restyled; `confirm()` and `alert()` replaced). */
export default function UserDialog({
  open,
  user,
  onClose,
  onSaved,
}: {
  open: boolean;
  user: ShopUserRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [f, setF] = useState({ name: '', username: '', email: '', role: 'pos_cashier', password: '', day_control: false });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setF(
      user
        ? { name: user.name || '', username: user.username, email: user.email || '', role: user.role, password: '', day_control: !!user.day_control }
        : { name: '', username: '', email: '', role: 'pos_cashier', password: '', day_control: false }
    );
  }, [open, user]);

  const save = async () => {
    if (!f.name.trim() || !f.username.trim() || (!user && !f.password)) {
      toast.error(user ? 'Name and username are required.' : 'Name, username and password are required.');
      return;
    }
    setBusy(true);
    try {
      if (user) await shopUserApi.updateUser(user.id, f);
      else await shopUserApi.createUser(f);
      toast.success(user ? 'User updated' : 'User added');
      onSaved();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || 'Could not save the user');
    } finally {
      setBusy(false);
    }
  };

  // WP-08 (owner decision Q2): the owner resets anyone's Quick PIN.
  const resetUserPin = async () => {
    if (!user) return;
    const ok = await confirm({ title: `Reset ${user.name || user.username}'s PIN?`, body: 'Their PIN stops working. They set a new one in Settings › POS & receipts with their password.', confirmLabel: 'Reset PIN' });
    if (!ok) return;
    try {
      await posApi.resetPin(user.id);
      toast.success('PIN reset');
    } catch (e: any) {
      toast.error(e?.error || e?.message || 'Could not reset the PIN');
    }
  };

  const deactivate = async () => {
    if (!user) return;
    const ok = await confirm({
      title: `Deactivate ${user.name || user.username}?`,
      body: 'They can no longer sign in. Their past sales and entries stay in the records.',
      confirmLabel: 'Deactivate',
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await shopUserApi.deleteUser(user.id);
      toast.success('User deactivated');
      onSaved();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || 'Could not deactivate the user');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={onClose} title={user ? 'Edit user' : 'Add user'} size="md">
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="Full name" htmlFor="user-name">
          <input id="user-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="Username" htmlFor="user-username">
          <input
            id="user-username"
            className="input"
            value={f.username}
            disabled={!!user}
            autoComplete="off"
            onChange={(e) => setF({ ...f, username: e.target.value })}
          />
        </Field>
        <Field label="Email (optional)" htmlFor="user-email">
          <input id="user-email" type="email" className="input" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        </Field>
        <Field label="Role" htmlFor="user-role">
          <select id="user-role" className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
            <option value="admin">Owner</option>
            <option value="accountant">Accountant</option>
            <option value="pos_cashier">Cashier</option>
          </select>
        </Field>
        <Field label={user ? 'New password (leave blank to keep)' : 'Password'} htmlFor="user-password" className="sm:col-span-2">
          <input
            id="user-password"
            type="password"
            className="input"
            autoComplete="new-password"
            value={f.password}
            onChange={(e) => setF({ ...f, password: e.target.value })}
          />
        </Field>
        {hasFeature('daySummary') && f.role === 'pos_cashier' && (
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" className="mt-0.5" checked={f.day_control} onChange={(e) => setF({ ...f, day_control: e.target.checked })} />
            <span>
              May open and close the day
              <span className="block text-xs text-fg-muted">Confirms the opening cash and counts the drawer at close on Day Summary. The owner always can.</span>
            </span>
          </label>
        )}
      </div>
      <div className="mt-5 flex items-center gap-2">
        {user && user.is_active && user.role !== 'admin' && (
          <Button type="button" variant="ghost" className="text-danger" disabled={busy} onClick={() => void deactivate()}>
            Deactivate…
          </Button>
        )}
        {user && user.is_active && (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void resetUserPin()} title="Clears this user's Quick PIN; they set a new one with their password">
            Reset PIN
          </Button>
        )}
        <div className="ml-auto flex gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" loading={busy} onClick={() => void save()}>
            {user ? 'Save user' : 'Add user'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
