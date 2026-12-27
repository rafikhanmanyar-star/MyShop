/**
 * WP-08 Quick PIN (owner decision Q2): each user sets their own 4–6 digit PIN with their current password. The owner
 * resets anyone's PIN in Settings › Users. PIN switching at the counter works only when the owner has switched it on.
 */
import React, { useState } from 'react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { posApi } from '../../../services/shopApi';

export default function MyPinCard() {
  const toast = useToast();
  const [pin, setPin] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await posApi.setPin(pin, pw);
      toast.success('Your PIN is set');
      setPin('');
      setPw('');
    } catch (x: any) {
      toast.error(x?.error || x?.message || 'The PIN was not set');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="My PIN" subtitle="For switching cashier at the counter (Ctrl+L). 4 to 6 digits." className="mt-3.5 max-w-[820px]">
      <form onSubmit={save} className="flex flex-wrap items-end gap-3" data-testid="my-pin">
        <label className="grid gap-1 text-sm"><span className="font-medium">New PIN</span>
          <input className="input w-32 font-mono" type="password" inputMode="numeric" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} autoComplete="new-password" /></label>
        <label className="grid gap-1 text-sm"><span className="font-medium">Your current password</span>
          <input className="input w-56" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" /></label>
        <Button type="submit" variant="secondary" loading={busy} disabled={pin.length < 4 || !pw}>Set my PIN</Button>
      </form>
    </Card>
  );
}
