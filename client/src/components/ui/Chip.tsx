import React from 'react';

/**
 * Chip — toggleable filter pill with an optional count.
 *
 *   <Chip selected={f === 'low'} onToggle={() => setF('low')} count={12}>Low stock</Chip>
 */
export interface ChipProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onToggle'> {
  selected?: boolean;
  onToggle?: () => void;
  count?: number;
}

export default function Chip({ selected = false, onToggle, count, children, className = '', ...props }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onToggle}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-[5px] text-xs font-medium transition-colors ${
        selected
          ? 'border-brand bg-brand text-brand-fg'
          : 'border-border bg-surface-1 text-fg hover:bg-surface-2'
      } ${className}`}
      {...props}
    >
      {children}
      {count != null && <span className={`num text-xs ${selected ? '' : 'text-fg-subtle'}`}>{count}</span>}
    </button>
  );
}
