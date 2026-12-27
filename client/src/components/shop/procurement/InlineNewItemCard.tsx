/**
 * Bill page inline new-item card (prototype: unknown barcode → "New item · barcode …"): name, unit cost,
 * sell price, category (shared picker), reorder level; picture later. "Create & add" makes the item and
 * puts it on the bill; "Full item form…" opens the complete item dialog instead.
 */
import React, { useEffect, useRef, useState } from 'react';
import Button from '../../ui/Button';
import CategoryPicker from '../../categories/CategoryPicker';

export interface NewItemFields {
  name: string;
  barcode?: string;
  unitCost: number;
  retailPrice: number;
  categoryId: string | null;
  subcategoryId: string | null;
  reorderPoint: number;
}

export interface InlineNewItemCardProps {
  /** What was scanned or typed: digits become the barcode, anything else the name. */
  query: string;
  onCreate: (f: NewItemFields) => Promise<void>;
  onCancel: () => void;
  onFullForm: () => void;
}

export default function InlineNewItemCard({ query, onCreate, onCancel, onFullForm }: InlineNewItemCardProps) {
  const isCode = /^\d{4,}$/.test(query.trim());
  const [name, setName] = useState(isCode ? '' : query.trim());
  const [cost, setCost] = useState('0');
  const [price, setPrice] = useState('0');
  const [cat, setCat] = useState('');
  const [assign, setAssign] = useState<{ categoryId: string | null; subcategoryId: string | null }>({ categoryId: null, subcategoryId: null });
  const [reorder, setReorder] = useState('5');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  const create = async () => {
    if (!name.trim()) {
      setErr('Give the item a name.');
      nameRef.current?.focus();
      return;
    }
    const c = parseFloat(cost) || 0;
    const p = parseFloat(price) || 0;
    if (c < 0 || p < 0) {
      setErr('Prices cannot be negative.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await onCreate({
        name: name.trim(),
        barcode: isCode ? query.trim() : undefined,
        unitCost: c,
        retailPrice: p,
        categoryId: assign.categoryId,
        subcategoryId: assign.subcategoryId,
        reorderPoint: Math.max(0, Math.floor(parseFloat(reorder) || 0)),
      });
    } catch (e: any) {
      setErr(e?.error || e?.message || 'The item was not created.');
    } finally {
      setBusy(false);
    }
  };

  const field = 'flex flex-col gap-1 text-caption font-medium text-fg-muted';
  return (
    <div className="mx-4 my-2.5 overflow-hidden rounded-lg border border-brand bg-surface-1" data-procurement-barcode-ignore data-testid="bill-new-item">
      <div className="border-b border-border px-3.5 py-2 text-sm font-semibold text-fg">
        New item{isCode && <> · barcode <span className="font-mono">{query.trim()}</span></>}
      </div>
      <div
        className="grid grid-cols-2 gap-3 p-3.5 md:grid-cols-4"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
            e.preventDefault();
            void create();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
      >
        <label className={`${field} col-span-2`}>
          Name
          <input ref={nameRef} className="input h-9" placeholder="e.g. Olpers Cream 200ml" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className={field}>
          Unit cost
          <input className="input h-9 text-right font-mono" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} aria-label="New item unit cost" />
        </label>
        <label className={field}>
          Sell price
          <input className="input h-9 text-right font-mono" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} aria-label="New item sell price" />
        </label>
        <label className={field}>
          Category
          <CategoryPicker
            mode="form"
            value={cat}
            aria-label="New item category"
            className="h-9"
            onChange={(v, a) => {
              setCat(v);
              setAssign(a);
            }}
          />
        </label>
        <label className={field}>
          Reorder at
          <input className="input h-9 text-right font-mono" inputMode="numeric" value={reorder} onChange={(e) => setReorder(e.target.value)} />
        </label>
        <div className={field}>
          Picture
          <Button type="button" variant="secondary" disabled title="Add a picture later from Inventory">
            Add later
          </Button>
        </div>
        <div className="flex items-end gap-2">
          <Button type="button" loading={busy} onClick={() => void create()}>
            Create &amp; add
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <div className="col-span-2 flex items-center gap-3 md:col-span-4">
          {err && <span role="alert" className="text-caption text-danger">{err}</span>}
          <button type="button" className="ml-auto text-caption font-semibold text-brand hover:underline" onClick={onFullForm}>
            Full item form…
          </button>
        </div>
      </div>
    </div>
  );
}
