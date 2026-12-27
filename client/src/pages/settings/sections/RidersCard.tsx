import React, { useCallback, useEffect, useState } from 'react';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import Modal from '../../../components/ui/Modal';
import { useConfirm } from '../../../components/ui/ConfirmDialog';
import { useToast } from '../../../components/ui/Toast';
import { shopRiderApi, type RiderActivityRow, type ShopRider } from '../../../services/shopApi';
import { Field } from '../SettingsKit';

/** Delivery riders (Cloud), moved from the old User Management tab; alerts and confirms replaced. */
export default function RidersCard() {
  const toast = useToast();
  const confirm = useConfirm();
  const [riders, setRiders] = useState<ShopRider[] | null>(null);
  const [create, setCreate] = useState<{ name: string; phone: string; password: string } | null>(null);
  const [pwTarget, setPwTarget] = useState<ShopRider | null>(null);
  const [pw, setPw] = useState('');
  const [activity, setActivity] = useState<{ rider: ShopRider; rows: RiderActivityRow[] | null } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = await shopRiderApi.getRiders();
      setRiders(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setRiders([]);
      toast.error(e?.message || 'Could not load riders');
    }
  }, [toast]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
      return true;
    } catch (e: any) {
      toast.error(e?.message || e?.error || 'Something went wrong');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveRider = async () => {
    if (!create) return;
    if (!create.name.trim() || !create.phone.trim() || !create.password) return toast.error('Name, phone and password are required.');
    if (await run(() => shopRiderApi.createRider({ name: create.name.trim(), phone: create.phone.trim(), password: create.password }), 'Rider added'))
      setCreate(null);
  };

  const toggle = async (r: ShopRider) => {
    const next = !r.is_active;
    const ok = await confirm({
      title: `${next ? 'Enable' : 'Disable'} rider ${r.name}?`,
      body: next ? 'They can sign in to the rider app again.' : 'They can no longer sign in to the rider app.',
      confirmLabel: next ? 'Enable' : 'Disable',
      tone: next ? 'primary' : 'danger',
    });
    if (ok) await run(() => shopRiderApi.setRiderActive(r.id, next), next ? 'Rider enabled' : 'Rider disabled');
  };

  const showActivity = async (r: ShopRider) => {
    setActivity({ rider: r, rows: null });
    try {
      const rows = await shopRiderApi.getRiderActivity(r.id);
      setActivity({ rider: r, rows: Array.isArray(rows) ? rows : [] });
    } catch (e: any) {
      setActivity(null);
      toast.error(e?.message || 'Could not load rider activity');
    }
  };

  return (
    <Card
      title="Delivery riders"
      subtitle="Riders sign in to the rider app with your shop slug, their phone number and their own password."
      padding="none"
      actions={
        <Button size="sm" onClick={() => setCreate({ name: '', phone: '', password: '' })}>
          + Add rider
        </Button>
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted">
              <th className="px-3 py-2.5">Name</th>
              <th className="px-3 py-2.5">Phone</th>
              <th className="px-3 py-2.5">Now</th>
              <th className="px-3 py-2.5">App access</th>
              <th className="px-3 py-2.5">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {riders == null ? (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-fg-subtle">
                  Loading…
                </td>
              </tr>
            ) : riders.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-fg-subtle">
                  No riders yet.
                </td>
              </tr>
            ) : (
              riders.map((r) => (
                <tr key={r.id} className="border-t border-border hover:bg-surface-2">
                  <td className="px-3 py-2.5">{r.name}</td>
                  <td className="px-3 py-2.5 tabular-nums">{r.phone_number}</td>
                  <td className="px-3 py-2.5">
                    <Badge tone={r.status === 'AVAILABLE' ? 'ok' : r.status === 'BUSY' ? 'warn' : 'muted'}>{String(r.status || '').toLowerCase()}</Badge>
                  </td>
                  <td className="px-3 py-2.5">
                    <Badge tone={r.is_active ? 'ok' : 'muted'}>{r.is_active ? 'active' : 'disabled'}</Badge>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right">
                    <Button size="sm" variant="ghost" onClick={() => (setPwTarget(r), setPw(''))}>
                      Password
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void toggle(r)}>
                      {r.is_active ? 'Disable' : 'Enable'}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void showActivity(r)}>
                      Activity
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal isOpen={!!create} onClose={() => setCreate(null)} title="Add rider" size="md">
        {create && (
          <div className="grid gap-3.5">
            <Field label="Full name" htmlFor="rider-name">
              <input id="rider-name" className="input" value={create.name} onChange={(e) => setCreate({ ...create, name: e.target.value })} />
            </Field>
            <Field label="Phone (Pakistan mobile)" htmlFor="rider-phone">
              <input id="rider-phone" className="input" inputMode="tel" value={create.phone} onChange={(e) => setCreate({ ...create, phone: e.target.value })} />
            </Field>
            <Field label="Password (4 letters or digits)" htmlFor="rider-pw" hint="The rider types this on the rider app.">
              <input id="rider-pw" type="password" autoComplete="new-password" maxLength={4} className="input" value={create.password} onChange={(e) => setCreate({ ...create, password: e.target.value })} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setCreate(null)}>
                Cancel
              </Button>
              <Button loading={busy} onClick={() => void saveRider()}>
                Add rider
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal isOpen={!!pwTarget} onClose={() => setPwTarget(null)} title={`Set password — ${pwTarget?.name ?? ''}`} size="sm">
        <div className="grid gap-3.5">
          <Field label="New password (4 letters or digits)" htmlFor="rider-new-pw">
            <input id="rider-new-pw" type="password" autoComplete="new-password" maxLength={4} className="input" value={pw} onChange={(e) => setPw(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setPwTarget(null)}>
              Cancel
            </Button>
            <Button
              loading={busy}
              disabled={!pw}
              onClick={() => void (pwTarget && run(() => shopRiderApi.setRiderPassword(pwTarget.id, pw), 'Password updated').then((ok) => ok && setPwTarget(null)))}
            >
              Save password
            </Button>
          </div>
        </div>
      </Modal>

      <Modal isOpen={!!activity} onClose={() => setActivity(null)} title={`Delivery activity — ${activity?.rider.name ?? ''}`} size="lg">
        {activity?.rows == null ? (
          <div className="py-6 text-center text-sm text-fg-subtle">Loading…</div>
        ) : activity.rows.length === 0 ? (
          <div className="py-6 text-center text-sm text-fg-subtle">No deliveries yet.</div>
        ) : (
          <div className="max-h-96 overflow-y-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-fg-muted">
                  <th className="px-2 py-2">Order</th>
                  <th className="px-2 py-2">Status</th>
                  <th className="px-2 py-2 text-right">Total</th>
                  <th className="px-2 py-2">Assigned</th>
                  <th className="px-2 py-2">Delivered</th>
                </tr>
              </thead>
              <tbody>
                {activity.rows.map((a) => (
                  <tr key={a.delivery_order_id} className="border-t border-border">
                    <td className="px-2 py-2">{a.order_number}</td>
                    <td className="px-2 py-2">
                      <Badge tone={a.delivery_status === 'DELIVERED' ? 'ok' : a.delivery_status === 'ON_THE_WAY' ? 'info' : a.delivery_status === 'PICKED' ? 'warn' : 'muted'}>
                        {a.delivery_status}
                      </Badge>
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">{Number(a.grand_total).toLocaleString()}</td>
                    <td className="px-2 py-2 text-fg-muted">{a.assigned_at ? new Date(a.assigned_at).toLocaleString() : '—'}</td>
                    <td className="px-2 py-2 text-fg-muted">{a.delivered_at ? new Date(a.delivered_at).toLocaleString() : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </Card>
  );
}
