/**
 * WP-08 Option B cart: numbered lines (picture, name, barcode and category), price, quantity stepper, discount, total,
 * remove. The selected line has the accent stripe; `*` / `/` open an inline quantity / price box on it.
 * Header: Hold F4 · Recall F9 (count) · History · Clear F11. Footer: the line keys.
 */
import React, { useEffect, useRef } from 'react';
import type { POSCartItem } from '../../../../types/pos';
import { m2 } from './posFormat';
import Kbd from './Kbd';

export type LineEdit = { kind: 'qty' | 'price'; lineId: string } | null;

interface Props {
  cart: POSCartItem[];
  selected: number;
  compact: boolean;
  heldCount: number;
  edit: LineEdit;
  categoryName: (item: POSCartItem) => string | null;
  barcodeOf: (item: POSCartItem) => string | null;
  onSelect: (i: number) => void;
  onQty: (i: number, delta: number) => void;
  onRemove: (i: number) => void;
  onEditDone: (value: string | null) => void;
  onHold: () => void;
  onRecall: () => void;
  onHistory: () => void;
  onClear: () => void;
  children?: React.ReactNode; // quick picks strip
}

export default function CartPanel(p: Props) {
  const qtySum = p.cart.reduce((a, l) => a + l.quantity, 0);
  return (
    <section aria-label="Cart" className={`flex min-h-0 flex-col overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm ${p.compact ? 'text-meta' : ''}`} data-testid="pos-cart">
      <div className="flex items-center gap-2.5 border-b border-border px-4 py-2.5">
        <b className="text-sm">Cart</b>
        <span className="text-caption text-fg-muted">{p.cart.length} lines · {qtySum} qty</span>
        <div className="ml-auto flex gap-1.5">
          <HeadBtn onClick={p.onHold} disabled={!p.cart.length}>Hold <Kbd>F4</Kbd></HeadBtn>
          <HeadBtn onClick={p.onRecall} disabled={!p.heldCount}>
            Recall <Kbd>F9</Kbd>
            {p.heldCount > 0 && <span className="rounded-full bg-brand-soft px-1.5 font-bold text-brand">{p.heldCount}</span>}
          </HeadBtn>
          <HeadBtn onClick={p.onHistory}>History <Kbd>Ctrl H</Kbd></HeadBtn>
          <HeadBtn onClick={p.onClear} disabled={!p.cart.length}>Clear <Kbd>F11</Kbd></HeadBtn>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
              <th className="w-9">#</th><th>Item</th><th className="!text-right">Price</th><th className="!text-right">Qty</th><th className="!text-right">Disc</th><th className="!text-right">Total</th><th className="w-11" />
            </tr>
          </thead>
          <tbody>
            {p.cart.length ? p.cart.map((l, i) => {
              const sel = i === p.selected;
              const total = l.unitPrice * l.quantity - l.discountAmount + l.taxAmount;
              const bc = p.barcodeOf(l);
              const cat = p.categoryName(l);
              return (
                <tr
                  key={l.id}
                  onClick={() => p.onSelect(i)}
                  aria-selected={sel}
                  data-testid="pos-line"
                  className={`cursor-pointer [&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2 [&_td]:align-middle ${sel ? '[&_td]:bg-brand-soft [&_td:first-child]:shadow-[inset_3px_0_0_var(--brand)]' : 'hover:[&_td]:bg-surface-2'}`}
                >
                  <td className="font-mono text-fg-subtle">{i + 1}</td>
                  <td>
                    <div className="flex items-center gap-2.5">
                      {!p.compact && (
                        <div className="grid size-10 flex-none place-items-center overflow-hidden rounded-[9px] bg-surface-3">
                          {l.imageUrl ? <img src={l.imageUrl} alt="" className="h-full w-full object-cover" /> : null}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-semibold">{l.name}{l.priceOverridden && <span className="ml-1.5 rounded bg-warning-soft px-1 text-micro font-semibold text-warning">price changed</span>}</div>
                        {!p.compact && (bc || cat) && <div className="truncate text-caption text-fg-subtle">{[bc ? `#${bc}` : null, cat].filter(Boolean).join(' · ')}</div>}
                      </div>
                    </div>
                  </td>
                  <td className="text-right font-mono">
                    {p.edit?.kind === 'price' && p.edit.lineId === l.id ? <InlineNum initial={String(l.unitPrice)} label="New price" onDone={p.onEditDone} /> : m2(l.unitPrice)}
                  </td>
                  <td className="text-right">
                    {p.edit?.kind === 'qty' && p.edit.lineId === l.id ? (
                      <InlineNum initial={String(l.quantity)} label="Quantity" onDone={p.onEditDone} />
                    ) : (
                      <span className="inline-flex items-center overflow-hidden rounded-[10px] border border-border-strong bg-surface-1">
                        <button type="button" aria-label="Less" className="size-8 bg-surface-3 text-md font-bold hover:bg-brand-soft hover:text-brand" onClick={(e) => { e.stopPropagation(); p.onQty(i, -1); }}>−</button>
                        <span className="w-11 text-center font-mono text-sm font-bold">{l.quantity}</span>
                        <button type="button" aria-label="More" className="size-8 bg-surface-3 text-md font-bold hover:bg-brand-soft hover:text-brand" onClick={(e) => { e.stopPropagation(); p.onQty(i, 1); }}>+</button>
                      </span>
                    )}
                  </td>
                  <td className="text-right font-mono text-fg-subtle">{l.discountAmount ? `−${m2(l.discountAmount)}` : '—'}</td>
                  <td className="text-right font-mono text-sm font-bold">{m2(total)}</td>
                  <td className="text-right">
                    <button type="button" aria-label={`Remove ${l.name}`} className="rounded-lg px-2 py-1 text-base text-fg-subtle hover:bg-danger-soft hover:text-danger" onClick={(e) => { e.stopPropagation(); p.onRemove(i); }}>✕</button>
                  </td>
                </tr>
              );
            }) : (
              <tr><td colSpan={7}>
                <div className="px-5 py-14 text-center text-fg-subtle">
                  <div className="mb-2 text-4xl" aria-hidden>⌕</div>
                  Scan the first item, or type a name above.<br />
                  <span className="text-caption">Quick picks are one keystroke away: <Kbd>Ctrl G</Kbd></span>
                </div>
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-4 border-t border-border bg-surface-2 px-4 py-2 text-caption text-fg-subtle">
        <span><Kbd>↑↓</Kbd> line</span><span><Kbd>+</Kbd><Kbd>−</Kbd> qty</span><span><Kbd>*</Kbd> set qty</span><span><Kbd>/</Kbd> price</span>
        <span><Kbd>Del</Kbd> remove</span><span><Kbd>F5</Kbd> discount</span><span><Kbd>Ctrl Z</Kbd> undo</span><span><Kbd>Ctrl L</Kbd> switch cashier</span>
        <span className="ml-auto"><Kbd>?</Kbd> all keys</span>
      </div>
      {p.children}
    </section>
  );
}

function HeadBtn({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...rest} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-caption font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg disabled:cursor-not-allowed disabled:opacity-45">
      {children}
    </button>
  );
}

function InlineNum({ initial, label, onDone }: { initial: string; label: string; onDone: (v: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  return (
    <input
      ref={ref}
      aria-label={label}
      data-testid="pos-inline-edit"
      inputMode="decimal"
      defaultValue={initial}
      className="w-20 rounded-md border border-brand px-2 py-1 text-right font-mono"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); onDone((e.target as HTMLInputElement).value); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(null); }
      }}
      onBlur={(e) => onDone(e.target.value)}
    />
  );
}
