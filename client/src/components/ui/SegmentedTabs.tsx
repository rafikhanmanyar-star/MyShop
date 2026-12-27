import React, { useRef } from 'react';

/**
 * SegmentedTabs — Modern pill tabs (`role="tablist"`); ←/→/Home/End move and select.
 *
 *   <SegmentedTabs label="Report period" items={[{ id: 'day', label: 'Today' }]} value={p} onChange={setP} />
 */
export interface SegmentedTabItem<T extends string> {
  id: T;
  label: React.ReactNode;
  count?: number;
}

export interface SegmentedTabsProps<T extends string> {
  items: SegmentedTabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
  /** id prefix for aria-controls wiring: tab = `${idPrefix}-tab-${id}`, panel = `${idPrefix}-panel-${id}` */
  idPrefix?: string;
}

export default function SegmentedTabs<T extends string>({ items, value, onChange, label, className = '', idPrefix }: SegmentedTabsProps<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (index: number) => {
    const next = (index + items.length) % items.length;
    refs.current[next]?.focus();
    onChange(items[next].id);
  };
  return (
    <div role="tablist" aria-label={label} className={`inline-flex gap-0.5 rounded-[12px] bg-surface-3 p-1 ${className}`}>
      {items.map((item, i) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={idPrefix ? `${idPrefix}-tab-${item.id}` : undefined}
            aria-controls={idPrefix ? `${idPrefix}-panel-${item.id}` : undefined}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.id)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') move(i + 1);
              else if (e.key === 'ArrowLeft') move(i - 1);
              else if (e.key === 'Home') move(0);
              else if (e.key === 'End') move(items.length - 1);
              else return;
              e.preventDefault();
            }}
            className={`inline-flex items-center gap-1.5 rounded-[9px] px-3.5 py-[7px] text-sm transition-colors ${
              selected ? 'bg-surface-1 font-semibold text-fg shadow-card' : 'font-medium text-fg-muted hover:text-fg'
            }`}
          >
            {item.label}
            {item.count != null && <span className="num text-xs text-fg-subtle">{item.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
