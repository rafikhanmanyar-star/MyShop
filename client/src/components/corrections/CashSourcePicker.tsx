import React, { useEffect, useId, useState } from 'react';
import { shiftsApi } from '../../services/shopApi';

/** Where counter cash goes or comes from (UAT F11/F12): an open drawer, or the safe with a note (owner). */
export type CashSourceChoice = { shiftId?: string; safe?: boolean; note?: string } | null;

interface Props {
  value: CashSourceChoice;
  onChange: (v: CashSourceChoice) => void;
  /** The owner may choose any open drawer or the safe; a cashier only their own drawer (the server checks it too). */
  isOwner: boolean;
  userId?: string | null;
  /** Label of the "no choice" option, e.g. "My open shift" where the server takes the user's own drawer. */
  defaultLabel?: string;
  disabled?: boolean;
}

/**
 * The drawer (open shift) or safe a cash movement uses. The server derives and checks it; this only asks. The safe is
 * owner-only and needs a note, so it stays distinguishable from counter cash.
 */
export default function CashSourcePicker({ value, onChange, isOwner, userId, defaultLabel, disabled }: Props) {
  const [open, setOpen] = useState<any[]>([]);
  const selectId = useId();
  const noteId = useId();
  useEffect(() => {
    shiftsApi
      .list({ status: 'open' })
      .then((rows: any) => setOpen((Array.isArray(rows) ? rows : rows?.data ?? []).filter((r: any) => r.status === 'open')))
      .catch(() => setOpen([]));
  }, []);
  const drawers = isOwner ? open : open.filter((s) => s.cashier_id === userId);
  const selected = value?.safe ? 'safe' : value?.shiftId ?? '';
  const time = (v: string) => new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="flex flex-col gap-[5px]" data-testid="cash-source-picker">
      <label htmlFor={selectId} className="text-meta font-medium text-fg-muted">
        Cash goes through <span className="font-normal text-fg-subtle">(drawer or safe)</span>
      </label>
      <select
        id={selectId}
        className="input"
        value={selected}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'safe') onChange({ safe: true, note: value?.note ?? '' });
          else onChange(v ? { shiftId: v } : null);
        }}
      >
        <option value="">{defaultLabel ?? 'Choose the drawer…'}</option>
        {drawers.map((s) => (
          <option key={s.id} value={s.id}>
            {`Drawer of ${s.cashier_name || 'cashier'} · ${s.terminal_name || 'counter'} · opened ${time(s.opening_time)}`}
          </option>
        ))}
        {isOwner && <option value="safe">Safe (owner, with a note: not counter cash)</option>}
      </select>
      {value?.safe && (
        <>
          <label htmlFor={noteId} className="text-meta font-medium text-fg-muted">Why the safe (note)</label>
          <input
            id={noteId}
            className="input"
            value={value.note ?? ''}
            disabled={disabled}
            placeholder="e.g. paid at the office from the safe"
            onChange={(e) => onChange({ safe: true, note: e.target.value })}
          />
        </>
      )}
    </div>
  );
}
