/** Month chips (prototype: "September 2026 · August · Pick month"). Future months cannot be picked. */
import React, { useState } from 'react';
import Chip from '../../../ui/Chip';
import { monthKeyOf, monthLabel, shiftMonth, type MonthKey } from './month';

export default function MonthPicker({ value, onChange, today = new Date() }: { value: MonthKey; onChange: (m: MonthKey) => void; today?: Date }) {
  const current = monthKeyOf(today);
  const previous = shiftMonth(current, -1);
  const [picking, setPicking] = useState(false);
  const other = value !== current && value !== previous;
  return (
    <div role="group" aria-label="Month" className="flex flex-wrap items-center gap-1.5">
      <Chip selected={value === current} onToggle={() => onChange(current)}>
        {monthLabel(current)}
      </Chip>
      <Chip selected={value === previous} onToggle={() => onChange(previous)}>
        {monthLabel(previous, false)}
      </Chip>
      {other && !picking && (
        <Chip selected onToggle={() => setPicking(true)}>
          {monthLabel(value)}
        </Chip>
      )}
      {picking ? (
        <input
          type="month"
          aria-label="Pick month"
          autoFocus
          max={current}
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            if (/^\d{4}-\d{2}$/.test(v) && v <= current) onChange(v);
          }}
          onBlur={() => setPicking(false)}
          className="rounded-full border border-border bg-surface-1 px-3 py-[3px] text-xs text-fg dark:[color-scheme:dark]"
        />
      ) : (
        <Chip onToggle={() => setPicking(true)}>Pick month</Chip>
      )}
    </div>
  );
}
