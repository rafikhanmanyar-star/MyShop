/**
 * WP-08 Option B scan box: always focused; `3*` sets a quantity for the next item; an exact barcode or SKU adds at
 * once (a barcode wedge types fast and ends with Enter: no list is shown); otherwise ↑/↓ + Enter choose from the
 * matches; Enter on an empty box never completes the sale (UAT25 MD-08: F12 does); Esc clears.
 */
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { POSProduct } from '../../../../types/pos';
import { m2 } from './posFormat';
import Kbd from './Kbd';

export interface ScanBarHandle { focus: () => void }

interface Props {
  exact: (q: string) => POSProduct | null;
  search: (q: string, limit?: number) => POSProduct[];
  onAdd: (p: POSProduct, qty: number) => void;
  onEmptyEnter: () => void;
  onArrowsWhenEmpty: (dir: 1 | -1) => void;
  onNotFound: (q: string) => void;
  disabled?: boolean;
}

const WEDGE_MS = 30;

const ScanBar = forwardRef<ScanBarHandle, Props>(function ScanBar({ exact, search, onAdd, onEmptyEnter, onArrowsWhenEmpty, onNotFound, disabled }, ref) {
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState('');
  const [qty, setQty] = useState<number | null>(null);
  const [sel, setSel] = useState(0);
  const keyTimes = useRef<number[]>([]);
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }), []);
  useEffect(() => { input.current?.focus(); }, []);

  const wedge = () => {
    const t = keyTimes.current;
    if (t.length < 4) return false;
    const gaps = t.slice(1).map((x, i) => x - t[i]);
    return gaps.every((g) => g < WEDGE_MS);
  };
  const matches = q && !wedge() ? search(q) : [];
  const add = (p: POSProduct) => {
    onAdd(p, qty ?? 1);
    setQ('');
    setQty(null);
    setSel(0);
    keyTimes.current = [];
  };

  const onChange = (v: string) => {
    keyTimes.current.push(performance.now());
    if (keyTimes.current.length > 40) keyTimes.current.shift();
    const m = /^(\d{1,3})\*$/.exec(v);
    if (m) {
      setQty(Math.max(1, Number(m[1])));
      setQ('');
      keyTimes.current = [];
      return;
    }
    setQ(v);
    setSel(0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const t = q.trim();
      if (!t) return onEmptyEnter();
      const hit = exact(t) ?? (wedge() ? null : matches[sel] ?? null);
      if (hit) add(hit);
      else {
        onNotFound(t);
        keyTimes.current = [];
      }
      return;
    }
    if (e.key === 'Escape') {
      if (q || qty) {
        e.preventDefault();
        e.stopPropagation();
        setQ('');
        setQty(null);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      if (!q) return onArrowsWhenEmpty(dir);
      setSel((s) => Math.max(0, Math.min(matches.length - 1, s + dir)));
    }
  };

  return (
    <div className="relative min-w-0" data-testid="pos-scan">
      <div className="flex items-center gap-2.5 rounded-2xl border-2 border-brand bg-surface-1 py-2 pl-4 pr-2.5 shadow-[0_0_0_5px_var(--brand-soft)]">
        <span aria-hidden className="text-lg text-brand">⌕</span>
        {qty != null && <span className="rounded-full bg-brand px-2.5 py-0.5 font-mono text-sm font-bold text-brand-fg" data-testid="pos-qty-prefix">× {qty}</span>}
        <input
          ref={input}
          id="pos-scan-input"
          className="min-w-0 flex-1 border-0 bg-transparent text-lg font-semibold outline-none placeholder:font-medium placeholder:text-fg-subtle"
          style={{ border: 'none', boxShadow: 'none', outline: 'none', background: 'transparent', padding: 0 }}
          placeholder="Scan barcode or type item name…"
          autoComplete="off"
          aria-label="Scan barcode or type item name"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          value={q}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <span className="hidden whitespace-nowrap text-caption text-fg-subtle xl:inline">
          <Kbd>F1</Kbd> focus · <Kbd>3*</Kbd> qty · <Kbd>Enter</Kbd> add
        </span>
      </div>
      {q && !wedge() && (
        <div role="listbox" aria-label="Matching items" className="absolute inset-x-0 top-[calc(100%+6px)] z-30 overflow-hidden rounded-2xl border border-border bg-surface-1 shadow-lg" data-testid="pos-matches">
          {matches.length ? matches.map((p, i) => (
            <div
              key={p.id}
              role="option"
              aria-selected={i === sel}
              onMouseDown={(e) => { e.preventDefault(); add(p); }}
              className={`grid cursor-pointer grid-cols-[44px_1fr_auto_auto] items-center gap-3 border-b border-border px-3.5 py-2 last:border-b-0 ${i === sel ? 'bg-brand-soft' : 'hover:bg-brand-soft'}`}
            >
              <div className="h-9 w-11 overflow-hidden rounded-lg bg-surface-3">{p.imageUrl && <img src={p.imageUrl} alt="" className="h-full w-full object-cover" />}</div>
              <div className="min-w-0">
                <div className="truncate font-semibold">{p.name}</div>
                <div className="truncate text-caption text-fg-subtle">{p.sku}{p.barcode ? ` · ${p.barcode}` : ''}</div>
              </div>
              <div className="font-mono font-bold">{m2(p.price)}</div>
              <span className={`rounded-md px-2 py-0.5 text-caption font-semibold ${p.stockLevel <= 0 ? 'bg-danger-soft text-danger' : p.stockLevel < 5 ? 'bg-warning-soft text-warning' : 'bg-success-soft text-success'}`}>
                {p.stockLevel <= 0 ? 'Out' : `${p.stockLevel} left`}
              </span>
            </div>
          )) : (
            <div className="px-3.5 py-3 text-sm text-fg-muted">No item matches “{q}”.</div>
          )}
        </div>
      )}
    </div>
  );
});

export default ScanBar;
