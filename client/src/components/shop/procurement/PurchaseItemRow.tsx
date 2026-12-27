import React from 'react';
import { Minus, Plus, X } from 'lucide-react';

/** Gross margin on retail: (retail − cost) / retail × 100. Read-only display for purchase lines. */
export function formatLineProfitMarginPct(unitCost: number, retailPrice: number): string {
  const retail = Number(retailPrice);
  if (!Number.isFinite(retail) || retail <= 0) return '—';
  const cost = Number(unitCost);
  if (!Number.isFinite(cost)) return '—';
  const pct = ((retail - cost) / retail) * 100;
  const rounded = Math.round(pct * 10) / 10;
  return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export interface LineItem {
  lineId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  /** Selling price (shop_products.retail_price); editable, synced to SKU when changed */
  retailPrice: number;
  taxAmount: number;
  subtotal: number;
  /** YYYY-MM-DD (may be empty until user sets — only for malformed loaded rows) */
  expiryDate: string;
  batchNo?: string;
  /** True for lines just added in the form: default expiry may need correction; cleared when user edits expiry */
  expiryHighlight?: boolean;
  /** Item created from the bill page (inline new-item card). */
  isNew?: boolean;
}

export interface PurchaseItemRowProps {
  line: LineItem;
  /** 1-based line number for cross-checking with supplier invoices */
  serialNumber: number;
  productName: string;
  /** Barcode or SKU shown under the name. */
  code?: string;
  currencyLabel: string;
  stock: number | null;
  reorderPoint?: number;
  selected?: boolean;
  onSelect?: () => void;
  onQuantityChange: (qty: number) => void;
  onUnitCostChange: (cost: number) => void;
  onRetailPriceChange: (price: number) => void;
  /** Persist cost + retail to the product (shop SKU); called on blur from price fields */
  onSkuPricesCommit: (productId: string, unitCost: number, retailPrice: number) => void;
  onExpiryChange: (isoDate: string) => void;
  onBatchNoChange: (batchNo: string) => void;
  onRemove: () => void;
  zebra?: boolean;
}

const cell = 'input h-8 rounded-sm px-2 text-right font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

function Qty({ qty, onChange }: { qty: number; onChange: (n: number) => void }) {
  return (
    <span className="inline-flex items-center overflow-hidden rounded-sm border border-border-strong bg-surface-1">
      <button type="button" onClick={() => onChange(Math.max(1, qty - 1))} className="px-2 py-1.5 text-fg-muted hover:bg-surface-3 hover:text-fg" aria-label="Decrease quantity">
        <Minus className="size-3.5" />
      </button>
      <input
        type="number"
        min={1}
        step={1}
        value={qty}
        aria-label="Quantity"
        onChange={(e) => onChange(Math.max(1, Math.floor(parseFloat(e.target.value) || 0)))}
        className="w-12 border-x border-border bg-transparent py-1 text-center font-mono tabular-nums text-fg [appearance:textfield] focus:outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <button type="button" onClick={() => onChange(qty + 1)} className="px-2 py-1.5 text-fg-muted hover:bg-surface-3 hover:text-fg" aria-label="Increase quantity">
        <Plus className="size-3.5" />
      </button>
    </span>
  );
}

export default function PurchaseItemRow({
  line,
  serialNumber,
  productName,
  code,
  currencyLabel,
  stock,
  reorderPoint = 0,
  selected,
  onSelect,
  onQuantityChange,
  onUnitCostChange,
  onRetailPriceChange,
  onSkuPricesCommit,
  onExpiryChange,
  onBatchNoChange,
  onRemove,
}: PurchaseItemRowProps) {
  const qty = Math.max(1, Math.floor(Number.isFinite(line.quantity) ? line.quantity : 0));
  const unitCostSafe = Number.isFinite(line.unitCost) ? line.unitCost : 0;
  const retailSafe = Number.isFinite(line.retailPrice) ? line.retailPrice : 0;
  const low = stock != null && stock <= reorderPoint;
  const commit = () => onSkuPricesCommit(line.productId, unitCostSafe, retailSafe);
  const sub = (
    <span className="text-caption text-fg-subtle">
      {code && <span className="font-mono">{code}</span>}
      {stock != null && <span className={low ? 'text-warning' : ''}>{code ? ' · ' : ''}{Number(stock).toLocaleString()} on hand{low ? ' (low)' : ''}</span>}
      {line.isNew && <span className="ml-1 rounded-full bg-info-soft px-1.5 text-info">new item</span>}
    </span>
  );

  return (
    <>
      <tr
        data-procurement-barcode-ignore
        data-testid="bill-line"
        onClick={onSelect}
        className={`hidden md:table-row [&_td]:border-b [&_td]:border-border [&_td]:px-2.5 [&_td]:py-2 ${selected ? '[&_td]:bg-brand-soft' : 'hover:[&_td]:bg-surface-2'}`}
      >
        <td className="w-10 text-center font-mono text-caption text-fg-subtle">{serialNumber}</td>
        <td className="min-w-[200px]">
          <div className="font-semibold text-fg">{productName}</div>
          {sub}
        </td>
        <td className="text-right"><Qty qty={qty} onChange={onQuantityChange} /></td>
        <td className="text-right">
          <input type="number" min={0} step={0.01} value={unitCostSafe} aria-label="Unit cost" onChange={(e) => onUnitCostChange(parseFloat(e.target.value) || 0)} onBlur={commit} className={`${cell} w-24`} />
        </td>
        <td className="text-right">
          <input type="number" min={0} step={0.01} value={retailSafe} aria-label="Sell price" onChange={(e) => onRetailPriceChange(parseFloat(e.target.value) || 0)} onBlur={commit} className={`${cell} w-24`} />
        </td>
        <td className="text-right font-mono text-caption tabular-nums text-fg-muted" title="Gross margin on the sell price">
          {formatLineProfitMarginPct(unitCostSafe, retailSafe)}
        </td>
        <td>
          <input
            type="date"
            value={(line.expiryDate || '').slice(0, 10)}
            onChange={(e) => onExpiryChange(e.target.value)}
            className={`input h-8 w-[9.5rem] rounded-sm px-2 text-sm ${line.expiryHighlight ? 'font-semibold text-danger' : ''}`}
            required
            aria-label="Expiry date"
            title={line.expiryHighlight ? 'Default expiry (a year from today): check it against the pack' : undefined}
          />
        </td>
        <td>
          <input type="text" value={line.batchNo ?? ''} onChange={(e) => onBatchNoChange(e.target.value)} placeholder="auto" className="input h-8 w-24 rounded-sm px-2 text-sm" aria-label="Batch number" />
        </td>
        <td className="whitespace-nowrap text-right font-mono font-semibold tabular-nums">{currencyLabel} {line.subtotal.toLocaleString()}</td>
        <td className="text-right">
          <button type="button" onClick={onRemove} className="rounded-sm p-1.5 text-fg-muted hover:bg-danger-soft hover:text-danger" aria-label="Remove line">
            <X className="size-4" />
          </button>
        </td>
      </tr>

      <tr data-procurement-barcode-ignore className="md:hidden">
        <td colSpan={10} className="border-b border-border p-3">
          <div className={`rounded-lg border p-3 ${selected ? 'border-brand bg-brand-soft' : 'border-border bg-surface-1'}`}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-semibold text-fg">
                  <span className="mr-1.5 font-mono text-fg-subtle">{serialNumber}.</span>
                  {productName}
                </p>
                {sub}
              </div>
              <button type="button" onClick={onRemove} className="rounded-sm p-1.5 text-fg-muted hover:text-danger" aria-label="Remove">
                <X className="size-4" />
              </button>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
              <label className="text-caption text-fg-muted">Qty<div className="mt-1"><Qty qty={qty} onChange={onQuantityChange} /></div></label>
              <label className="text-caption text-fg-muted">Margin<div className="mt-1 font-mono text-sm text-fg">{formatLineProfitMarginPct(unitCostSafe, retailSafe)}</div></label>
              <label className="text-caption text-fg-muted">Unit cost
                <input type="number" min={0} step={0.01} value={unitCostSafe} onChange={(e) => onUnitCostChange(parseFloat(e.target.value) || 0)} onBlur={commit} className={`${cell} mt-1 w-full`} />
              </label>
              <label className="text-caption text-fg-muted">Sell price
                <input type="number" min={0} step={0.01} value={retailSafe} onChange={(e) => onRetailPriceChange(parseFloat(e.target.value) || 0)} onBlur={commit} className={`${cell} mt-1 w-full`} />
              </label>
              <label className="text-caption text-fg-muted">Expiry *
                <input type="date" value={(line.expiryDate || '').slice(0, 10)} onChange={(e) => onExpiryChange(e.target.value)} className={`input mt-1 h-9 w-full ${line.expiryHighlight ? 'font-semibold text-danger' : ''}`} required />
              </label>
              <label className="text-caption text-fg-muted">Batch
                <input type="text" value={line.batchNo ?? ''} onChange={(e) => onBatchNoChange(e.target.value)} placeholder="auto" className="input mt-1 h-9 w-full" />
              </label>
            </div>
            <p className="mt-3 text-right font-mono text-sm font-semibold">Total {currencyLabel} {line.subtotal.toLocaleString()}</p>
          </div>
        </td>
      </tr>
    </>
  );
}
