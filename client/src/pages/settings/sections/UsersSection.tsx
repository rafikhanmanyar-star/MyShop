import React, { useCallback, useEffect, useState } from 'react';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { shopApi, shopUserApi } from '../../../services/shopApi';
import type { Approvals } from '../../../shared/settingsAccess';
import { settingsApi, type ApprovalsResponse } from '../settingsApi';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { Field, LoadState, LockBanner, SectionHeading, SettingsFooter, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import ApprovalsCard from './ApprovalsCard';
import UserDialog, { ROLE_LABEL, type ShopUserRow } from './UserDialog';

interface AccessForm {
  approvals: Approvals;
  autoLogoutMinutes: number;
}

/**
 * Users & access (prototype `s-*-02-users`): users table, the Approvals card and automatic
 * sign-out (moved here from POS preferences). Users save through their dialog; the rest through
 * the footer. Quick PIN arrives with WP-08, so the column shows "—".
 */
export default function UsersSection({ canEdit, label, userName }: SectionProps) {
  const toast = useToast();
  const lock = useSectionLock('users', canEdit, userName);
  const [users, setUsers] = useState<ShopUserRow[] | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; user: ShopUserRow | null }>({ open: false, user: null });
  const [enforcement, setEnforcement] = useState<ApprovalsResponse['enforcement'] | undefined>();

  const loadUsers = useCallback(async () => {
    try {
      const list = await shopUserApi.getUsers();
      const order: Record<string, number> = { admin: 0, pos_cashier: 1, accountant: 2 };
      const rows = Array.isArray(list) ? [...(list as ShopUserRow[])] : [];
      rows.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || Number(b.is_active) - Number(a.is_active) || (a.name || a.username).localeCompare(b.name || b.username));
      setUsers(rows);
    } catch (e: any) {
      setUsers([]);
      toast.error(e?.message || 'Could not load users');
    }
  }, [toast]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const load = useCallback(async (): Promise<AccessForm> => {
    const [a, pos] = await Promise.all([settingsApi.getApprovals(), shopApi.getPosSettings()]);
    setEnforcement(a.enforcement);
    return { approvals: a.approvals, autoLogoutMinutes: Number(pos?.auto_logout_minutes) || 0 };
  }, []);

  const save = useCallback(async (next: AccessForm, prev: AccessForm) => {
    if (JSON.stringify(next.approvals) !== JSON.stringify(prev.approvals)) await settingsApi.putApprovals(next.approvals);
    if (next.autoLogoutMinutes !== prev.autoLogoutMinutes) {
      const fresh = await shopApi.getPosSettings();
      await shopApi.updatePosSettings({ ...fresh, auto_logout_minutes: next.autoLogoutMinutes });
    }
  }, []);

  const form = useSettingsForm<AccessForm>({
    load,
    save,
    lock,
    canEdit,
    validate: (v) => (v.autoLogoutMinutes < 0 || v.autoLogoutMinutes > 480 ? 'Automatic sign-out must be 0–480 minutes' : null),
    onSaved: () => toast.success('Saved'),
    onError: (m) => toast.error(m),
  });
  useRegisterSettingsForm(form);
  const v = form.value;

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <Card
        title="Users"
        padding="none"
        className="max-w-[820px]"
        actions={
          <Button size="sm" onClick={() => setDialog({ open: true, user: null })}>
            + Add user
          </Button>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted">
                <th className="px-3 py-2.5">Name</th>
                <th className="px-3 py-2.5">Username</th>
                <th className="px-3 py-2.5">Role</th>
                <th className="px-3 py-2.5">Quick PIN</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {users == null ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-fg-subtle">
                    Loading…
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-fg-subtle">
                    No users yet.
                  </td>
                </tr>
              ) : (
                users.map((u) => (
                  <tr key={u.id} className="border-t border-border hover:bg-surface-2">
                    <td className="px-3 py-2.5">{u.name || u.username}</td>
                    <td className="px-3 py-2.5">{u.username}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={u.role === 'admin' ? 'brand' : 'muted'}>{ROLE_LABEL[u.role] ?? u.role}</Badge>
                    </td>
                    <td className="px-3 py-2.5" title="Quick PIN sign-in is not available yet">
                      —
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge tone={u.is_active ? 'ok' : 'muted'}>{u.is_active ? 'active' : 'inactive'}</Badge>
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <Button size="sm" variant="ghost" onClick={() => setDialog({ open: true, user: u })} aria-label={`Edit ${u.name || u.username}`}>
                        Edit
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <LoadState form={form} />
      {v && (
        <>
          <ApprovalsCard
            approvals={v.approvals}
            enforcement={enforcement}
            readOnly={!form.editable}
            onChange={(approvals) => form.update({ approvals })}
          />
          <Card title="Automatic sign-out" className="mt-3.5 max-w-[820px]">
            <Field
              label="Sign a user out after this many idle minutes (0 = never)"
              htmlFor="users-auto-logout"
              hint="Applies to every PC of this shop."
              className="max-w-xs"
            >
              <input
                id="users-auto-logout"
                type="number"
                min={0}
                max={480}
                className="input tabular-nums"
                value={v.autoLogoutMinutes}
                disabled={!form.editable}
                onChange={(e) => form.update({ autoLogoutMinutes: Math.max(0, parseInt(e.target.value, 10) || 0) })}
              />
            </Field>
          </Card>
          <SettingsFooter form={form} />
        </>
      )}
      <UserDialog open={dialog.open} user={dialog.user} onClose={() => setDialog({ open: false, user: null })} onSaved={() => void loadUsers()} />
    </div>
  );
}
