/**
 * WP-08 gate: the POS sells only when a drawer is open.
 * - Simple (owner decision Q1): the day must be open; the card links to Day Summary (the day never opens by itself).
 * - Network / Cloud (Q3): a counter that requires a shift needs this cashier's open shift on it; the card opens it with
 *   the counted opening cash.
 * The server refuses the same sales, so the gate is a convenience, not the control.
 */
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { hasFeature } from '../../../../config/edition';
import { useShifts } from '../../../../context/ShiftsContext';
import { usePOS } from '../../../../context/POSContext';
import { posApi } from '../../../../services/shopApi';
import { useDayCurrent } from '../../day/DayStatus';
import MoneyInput from '../../../ui/MoneyInput';
import Button from '../../../ui/Button';

export function usePosGate(): { blocked: boolean; card: React.ReactNode } {
  const simple = hasFeature('daySummary');
  const day = useDayCurrent(30000);
  const { currentShift, startShift } = useShifts();
  const { selectedTerminalId } = usePOS();
  const [requires, setRequires] = useState<boolean | null>(null);
  const [cash, setCash] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (simple) return;
    posApi.shiftRequirement().then((r) => setRequires(r.terminals.find((t) => t.id === selectedTerminalId)?.effective ?? null)).catch(() => setRequires(null));
  }, [simple, selectedTerminalId]);

  if (simple) {
    if (!day || day.day) return { blocked: false, card: null };
    return {
      blocked: true,
      card: (
        <GateCard title="The day is not open" testid="pos-gate-day">
          <p>Nothing is sold until the day is opened with the counted cash. It never opens by itself.</p>
          <Link to="/day" className="inline-flex rounded-lg bg-brand px-4 py-2 font-semibold text-brand-fg">{day.canControl ? 'Open the day' : 'Day Summary'}</Link>
          {!day.canControl && <p className="text-caption text-fg-muted">Ask the owner, or a cashier allowed to, to open it.</p>}
        </GateCard>
      ),
    };
  }
  if (!requires || currentShift || !selectedTerminalId) return { blocked: false, card: null };
  const open = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number(cash);
    if (!Number.isFinite(n) || n < 0 || cash.trim() === '') return setErr('Count the drawer and enter the opening cash.');
    setBusy(true);
    setErr(null);
    try {
      await startShift(selectedTerminalId, n);
    } catch (x: any) {
      setErr(x?.error || x?.message || 'The shift could not be opened.');
    } finally {
      setBusy(false);
    }
  };
  return {
    blocked: true,
    card: (
      <GateCard title="Open your shift" testid="pos-gate-shift">
        <p>This counter needs an open shift before selling.</p>
        <form onSubmit={open} className="grid gap-3 text-left">
          <MoneyInput label="Opening cash in the drawer" value={cash} onValueChange={setCash} autoFocus />
          {err && <p role="alert" className="text-sm text-danger">{err}</p>}
          <Button type="submit" variant="primary" loading={busy}>Open shift</Button>
        </form>
      </GateCard>
    ),
  };
}

function GateCard({ title, children, testid }: { title: string; children: React.ReactNode; testid: string }) {
  return (
    <div className="absolute inset-0 z-20 grid place-items-center bg-[var(--scrim)]/40 backdrop-blur-[1px]" data-testid={testid}>
      <div className="grid w-[min(420px,92%)] gap-3 rounded-2xl border border-border bg-surface-1 p-6 text-center text-sm shadow-lg">
        <h2 className="text-lg font-bold">{title}</h2>
        {children}
      </div>
    </div>
  );
}
