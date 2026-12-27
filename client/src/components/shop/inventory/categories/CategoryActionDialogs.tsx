import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import Modal from '../../../ui/Modal';
import Button from '../../../ui/Button';
import { useToast } from '../../../ui/Toast';
import { shopApi } from '../../../../services/shopApi';
import type { InventoryItem } from '../../../../types/inventory';
import CategoryPicker from '../../../categories/CategoryPicker';
import { notifyCategoriesChanged } from '../../../categories/useCategoryTree';
import {
  UNCATEGORISED,
  categoryLabel,
  findNode,
  mergeExclusions,
  pickerGroups,
  type CategoryNode,
} from '../../../categories/categoryTree';

/**
 * WP-20 — Categories tab action dialogs (prototype v11 captures c06 move, c07 merge, c08 assign, c09 archive).
 * Behavioural corrections recorded in the WP-20 report: merge excludes the source and invalid parent/child
 * targets (owner decision 6); assign counts are real; archive destination excludes the archived category.
 */
export type ActionDialog = { kind: 'move' | 'merge' | 'assign' | 'archive'; id: string; productId?: string } | null;

interface Props {
  dialog: ActionDialog;
  tree: CategoryNode[];
  items: InventoryItem[];
  itemCount: number;
  onClose: () => void;
  onDone: () => void;
}

const Notice = ({ tone, children }: { tone: 'info' | 'warn'; children: React.ReactNode }) => (
  <div className={`rounded-[10px] px-3 py-2 text-meta ${tone === 'info' ? 'bg-info-soft text-info' : 'bg-warning-soft text-warning'}`}>{children}</div>
);

const Field = ({ id, label, children }: { id: string; label: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-[5px]">
    <label htmlFor={id} className="text-meta font-medium text-fg-muted">
      {label}
    </label>
    {children}
  </div>
);

const errText = (e: any) => e?.error || e?.message || 'Something went wrong.';

export default function CategoryActionDialogs({ dialog, tree, items, itemCount, onClose, onDone }: Props) {
  const toast = useToast();
  const fieldId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState('');
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [scan, setScan] = useState('');
  const scanRef = useRef<HTMLInputElement>(null);
  const firstRef = useRef<HTMLSelectElement>(null);

  const hit = dialog && dialog.id !== UNCATEGORISED ? findNode(tree, dialog.id) : null;
  const name = dialog?.id === UNCATEGORISED ? 'Uncategorised' : hit ? (hit.isSub ? `${hit.main.name} › ${hit.node.name}` : hit.node.name) : '';
  const shortName = dialog?.id === UNCATEGORISED ? 'Uncategorised' : hit?.node.name ?? '';

  const mergeExclude = useMemo(() => (dialog?.kind === 'merge' ? mergeExclusions(tree, dialog.id) : []), [dialog, tree]);
  const archiveExclude = useMemo(
    () => (dialog?.kind === 'archive' && hit ? [hit.node.id, ...(hit.isSub ? [] : hit.main.subs.map((s) => s.id))] : []),
    [dialog, hit]
  );

  useEffect(() => {
    if (!dialog) return;
    setBusy(false);
    setError(null);
    setScan('');
    setTicked(new Set(dialog.productId ? [dialog.productId] : []));
    if (dialog.kind === 'move') setTarget(tree.find((m) => m.id !== hit?.main.id)?.id ?? '');
    else if (dialog.kind === 'merge') setTarget(pickerGroups(tree, 'form', { exclude: mergeExclude, includeUncategorised: false })[0]?.options[0]?.value ?? '');
    else if (dialog.kind === 'archive') setTarget(UNCATEGORISED);
    else setTarget(dialog.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialog?.kind, dialog?.id, dialog?.productId]);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      const msg = await fn();
      toast.success(msg);
      notifyCategoriesChanged();
      onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const footer = (label: string, variant: 'primary' | 'danger', action: () => void, disabled = false) => (
    <>
      {error && (
        <div role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-meta text-danger">
          {error}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button variant={variant} loading={busy} disabled={disabled} onClick={action}>
          {label}
        </Button>
      </div>
    </>
  );

  // ----- Assign: scan or tick -----
  const q = scan.trim().toLocaleLowerCase();
  const assignRows = useMemo(() => {
    if (dialog?.kind !== 'assign') return [];
    const list = q
      ? items.filter((i) => i.name.toLocaleLowerCase().includes(q) || (i.barcode ?? '') === scan.trim() || i.sku.toLocaleLowerCase().includes(q))
      : items;
    // Prototype order (list order); the first 200 plus anything ticked further down.
    const base = list.slice(0, 200);
    const inBase = new Set(base.map((i) => i.id));
    return [...base, ...list.filter((i) => ticked.has(i.id) && !inBase.has(i.id))];
  }, [dialog?.kind, items, q, scan, ticked]);

  const toggle = (id: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onScanKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const code = scan.trim();
    if (!code) return;
    const exact = items.find((i) => i.barcode === code || i.sku.toLocaleLowerCase() === code.toLocaleLowerCase());
    const pick = exact ?? (assignRows.filter((i) => !ticked.has(i.id)).length === 1 ? assignRows.find((i) => !ticked.has(i.id)) : undefined);
    if (pick) {
      setTicked((prev) => new Set(prev).add(pick.id));
      setScan('');
    } else {
      setError(`No single item matches “${code}”.`);
    }
  };

  if (!dialog) return null;

  if (dialog.kind === 'move' && hit) {
    return (
      <Modal isOpen hideClose onClose={onClose} title={`Move “${shortName}” to another main category`} size="sm" initialFocusRef={firstRef}>
        <div className="grid gap-3.5">
          <Field id={fieldId} label="New main category">
            <select ref={firstRef} id={fieldId} className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
              {tree.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </Field>
          <Notice tone="info">
            All {itemCount} items keep this sub-category; only the parent changes. Reports for past periods are unaffected.
          </Notice>
          {footer('Move', 'primary', () =>
            run(async () => {
              await shopApi.updateShopCategory(hit.node.id, { parentId: target });
              return 'Moved';
            }), !target || target === hit.main.id)}
        </div>
      </Modal>
    );
  }

  if (dialog.kind === 'merge' && hit) {
    return (
      <Modal isOpen hideClose onClose={onClose} title={`Merge “${name}” into…`} size="sm" initialFocusRef={firstRef}>
        <div className="grid gap-3.5">
          <Field id={fieldId} label="Keep this category">
            <CategoryPicker
              ref={firstRef}
              id={fieldId}
              mode="form"
              tree={tree}
              allowCreate={false}
              includeUncategorised={false}
              exclude={mergeExclude}
              value={target}
              onChange={(v) => setTarget(v)}
            />
          </Field>
          <Notice tone="warn">
            {itemCount} items move to the kept category. “{name}” is archived (not deleted) and can be restored; past sales keep their
            original category in reports.
          </Notice>
          {footer('Merge', 'danger', () =>
            run(async () => {
              const r = await shopApi.mergeCategory(hit.node.id, target);
              return `Merged · ${r.moved} items reassigned`;
            }), !target)}
        </div>
      </Modal>
    );
  }

  if (dialog.kind === 'archive' && hit) {
    return (
      <Modal isOpen hideClose onClose={onClose} title={`Archive “${name}”?`} size="sm" initialFocusRef={itemCount ? firstRef : undefined}>
        <div className="grid gap-3.5">
          {itemCount > 0 ? (
            <>
              <Notice tone="warn">This category still has {itemCount} items. Choose where they go first.</Notice>
              <Field id={fieldId} label="Move items to">
                <CategoryPicker
                  ref={firstRef}
                  id={fieldId}
                  mode="form"
                  tree={tree}
                  allowCreate={false}
                  exclude={archiveExclude}
                  value={target}
                  onChange={(v) => setTarget(v)}
                />
              </Field>
            </>
          ) : (
            <Notice tone="info">The category is empty. It will be hidden everywhere and can be restored from “Show archived”.</Notice>
          )}
          {footer('Archive', 'danger', () =>
            run(async () => {
              await shopApi.archiveCategory(hit.node.id, itemCount > 0 ? target : undefined);
              return 'Archived';
            }))}
        </div>
      </Modal>
    );
  }

  if (dialog.kind === 'assign') {
    const targetLabel = categoryLabel(tree, target === UNCATEGORISED ? null : target, null);
    return (
      <Modal isOpen hideClose onClose={onClose} title="Assign items to a category" size="sm" className="sm:max-w-[640px]!" initialFocusRef={scanRef}>
        <div className="grid gap-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              ref={scanRef}
              className="input min-w-0 flex-1"
              placeholder="Scan barcode or search…"
              aria-label="Scan barcode or search items"
              value={scan}
              onChange={(e) => {
                setScan(e.target.value);
                setError(null);
              }}
              onKeyDown={onScanKey}
            />
            <span className="text-xs text-fg-muted">scan items one by one, or tick below</span>
          </div>
          <div className="card max-h-[220px] overflow-auto" role="group" aria-label="Items">
            <table className="w-full border-collapse text-sm">
              <tbody>
                {assignRows.map((i) => (
                  <tr key={i.id} className="border-b border-border last:border-b-0">
                    <td className="w-10 px-3 py-2.5">
                      <input
                        type="checkbox"
                        className="size-4 accent-[var(--brand)]"
                        checked={ticked.has(i.id)}
                        onChange={() => toggle(i.id)}
                        aria-label={`Select ${i.name}`}
                      />
                    </td>
                    <td className="px-3 py-2.5 text-fg">{i.name}</td>
                    <td className="px-3 py-2.5 text-xs text-fg-subtle">{categoryLabel(tree, i.category, i.subcategoryId)}</td>
                  </tr>
                ))}
                {assignRows.length === 0 && (
                  <tr>
                    <td className="p-[30px] text-center text-fg-subtle">No items match.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <Field id={fieldId} label="Assign selected to">
            <CategoryPicker id={fieldId} mode="form" value={target} onChange={(v) => setTarget(v)} />
          </Field>
          {footer(
            'Assign',
            'primary',
            () =>
              run(async () => {
                const r = await shopApi.assignCategory([...ticked], target === UNCATEGORISED ? null : target);
                return `${r.assigned} item${r.assigned === 1 ? '' : 's'} assigned to ${targetLabel}`;
              }),
            ticked.size === 0 || !target
          )}
        </div>
      </Modal>
    );
  }

  return null;
}
