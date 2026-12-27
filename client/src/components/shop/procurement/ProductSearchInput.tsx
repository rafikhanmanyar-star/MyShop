/**
 * Bill page scan bar (prototype `billscan`): "Scanner ready", a qty-prefix chip (type 12* then scan = qty 12),
 * one big input for barcode or item name, a match dropdown, and for an unknown code "Create item from this
 * barcode" (opens the inline new-item card). With the input empty, ↑/↓ move the selected line and Del removes it.
 */
import React, { useRef } from 'react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';

export type ProductOption = {
  id: string;
  name: string;
  sku?: string;
  barcode?: string;
  cost_price?: number;
  costPrice?: number;
  average_cost?: number;
  retail_price?: number;
  retailPrice?: number;
};

export interface ProductSearchInputProps {
  currencyLabel: string;
  productSearch: string;
  dropdownOpen: boolean;
  products: ProductOption[];
  loadingData?: boolean;
  onSearchChange: (q: string) => void;
  onOpenChange: (open: boolean) => void;
  onSelectProduct: (p: ProductOption) => void;
  /** Full item form (every field). */
  onAddSku: () => void;
  onEnterAdd?: (p: ProductOption) => void;
  /** Unknown code or name: open the inline new-item card with it. */
  onCreateItem?: (query: string) => void;
  /** Pending quantity for the next scan (from "12*"). */
  qtyPrefix?: number | null;
  onQtyPrefix?: (n: number | null) => void;
  /** Line navigation while the input is empty. */
  onLineKey?: (key: 'up' | 'down' | 'delete') => void;
  onHand?: (productId: string) => number | null;
  hideCatalogHint?: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
}

export default function ProductSearchInput({
  currencyLabel,
  productSearch,
  dropdownOpen,
  products,
  loadingData,
  onSearchChange,
  onOpenChange,
  onSelectProduct,
  onAddSku,
  onEnterAdd,
  onCreateItem,
  qtyPrefix,
  onQtyPrefix,
  onLineKey,
  onHand,
  inputRef,
}: ProductSearchInputProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const query = productSearch.trim();
  const lower = query.toLowerCase();

  const filtered = products.filter(
    (p) =>
      !query ||
      p.name?.toLowerCase().includes(lower) ||
      p.sku?.toLowerCase().includes(lower) ||
      (p.barcode && (p.barcode === query || p.barcode.toLowerCase().includes(lower)))
  );
  const exactBarcode = query && products.find((p) => p.barcode && p.barcode.trim() === query);
  const enterTarget = exactBarcode || (filtered.length >= 1 && query ? filtered[0] : null);

  return (
    <div ref={wrapRef} className="relative flex flex-wrap items-center gap-2.5 bg-brand-soft px-4 py-2" data-testid="bill-scan-bar">
      <Badge tone="ok">Scanner ready</Badge>
      {qtyPrefix ? <Badge tone="brand">× {qtyPrefix}</Badge> : null}
      <input
        ref={inputRef}
        id="procurement-bill-product-search"
        type="text"
        autoComplete="off"
        value={productSearch}
        aria-label="Scan barcode or type item name"
        onChange={(e) => {
          const v = e.target.value;
          const m = v.match(/^(\d+)\*$/);
          if (m && onQtyPrefix) {
            onQtyPrefix(Math.max(1, parseInt(m[1], 10)));
            onSearchChange('');
            return;
          }
          onSearchChange(v);
          onOpenChange(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (!query) return;
            if (enterTarget && onEnterAdd) {
              onEnterAdd(enterTarget);
              onOpenChange(false);
            } else if (onCreateItem) {
              onCreateItem(query);
              onOpenChange(false);
            }
            return;
          }
          if (e.key === 'Escape') {
            if (query || qtyPrefix) {
              e.preventDefault();
              e.stopPropagation();
              onSearchChange('');
              onQtyPrefix?.(null);
              onOpenChange(false);
            }
            return;
          }
          if (!query && onLineKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Delete')) {
            e.preventDefault();
            onLineKey(e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : 'delete');
          }
        }}
        onClick={() => query && onOpenChange(true)}
        onBlur={(e) => {
          if (wrapRef.current?.contains(e.relatedTarget as Node)) return;
          onOpenChange(false);
        }}
        placeholder="Scan barcode or type item name, then Enter…"
        className="input h-11 min-w-[220px] flex-1 text-base"
      />
      <span className="hidden text-caption text-fg-muted lg:inline">
        Scan again = +1 · <kbd>12*</kbd> then scan = qty 12 · <kbd>↑</kbd><kbd>↓</kbd> line · <kbd>Del</kbd> remove · <kbd>Esc</kbd> clear
      </span>
      {!loadingData && products.length === 0 && <span className="text-caption text-warning">No items yet: create one from a barcode.</span>}

      {dropdownOpen && query && (
        <div className="absolute left-4 right-4 top-full z-20 mt-1 overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
          {filtered.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2 bg-warning-soft px-3 py-2.5 text-sm text-fg">
              {/^\d{4,}$/.test(query) ? (
                <span>
                  Barcode <b className="font-mono">{query}</b> is not in your items.
                </span>
              ) : (
                <span>No item matches “{query}”.</span>
              )}
              <Button type="button" size="sm" onMouseDown={(e) => e.preventDefault()} onClick={() => { onCreateItem?.(query); onOpenChange(false); }}>
                {/^\d{4,}$/.test(query) ? 'Create item from this barcode' : 'Create this item'}
              </Button>
              <Button type="button" size="sm" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={() => { onAddSku(); onOpenChange(false); }}>
                Full item form…
              </Button>
            </div>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {filtered.slice(0, 8).map((p, i) => {
                  const cost = Number(p.cost_price ?? p.costPrice ?? p.average_cost ?? 0);
                  const oh = onHand?.(p.id);
                  return (
                    <tr
                      key={p.id}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { onSelectProduct(p); onOpenChange(false); }}
                      className={`cursor-pointer border-b border-border last:border-0 hover:bg-surface-2 ${i === 0 ? 'bg-brand-soft' : ''}`}
                    >
                      <td className="px-3 py-2 font-medium text-fg">{p.name}</td>
                      <td className="px-3 py-2 font-mono text-caption text-fg-subtle">{p.barcode || p.sku || ''}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-fg-muted">last cost {currencyLabel} {cost.toLocaleString()}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-fg-muted">{oh != null ? `${oh} on hand` : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
