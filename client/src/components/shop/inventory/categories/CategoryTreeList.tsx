import React, { useRef } from 'react';
import Badge from '../../../ui/Badge';
import { UNCATEGORISED, type CategoryNode, type CategoryRecord } from '../../../categories/categoryTree';

/**
 * WP-20 — Categories tab tree (prototype v11 `.split .list`, captures c01/c02): always-expanded mains with
 * "↳" subs, item counts, selected row = brand-soft with a 3 px inset brand bar. ARIA tree with roving focus:
 * ↑/↓ move and select, Home/End jump.
 */
interface Props {
  tree: CategoryNode[];
  uncategorisedCount: number;
  selectedId: string;
  onSelect: (id: string) => void;
}

type Row = { id: string; level: 1 | 2; rec: CategoryRecord; subs?: number; system?: boolean };

export default function CategoryTreeList({ tree, uncategorisedCount, selectedId, onSelect }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rows: Row[] = [
    ...tree.flatMap((m) => [
      { id: m.id, level: 1 as const, rec: m, subs: m.subs.length },
      ...m.subs.map((s) => ({ id: s.id, level: 2 as const, rec: s })),
    ]),
    { id: UNCATEGORISED, level: 1, rec: { id: UNCATEGORISED, name: 'Uncategorised', item_count: uncategorisedCount }, subs: 0, system: true },
  ];

  const focusRow = (id: string) => {
    onSelect(id);
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>(`[data-cat="${CSS.escape(id)}"]`)?.focus());
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = rows.findIndex((r) => r.id === selectedId);
    const next =
      e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : null;
    if (next == null) return;
    e.preventDefault();
    const row = rows[Math.max(0, Math.min(rows.length - 1, next))];
    if (row) focusRow(row.id);
  };

  return (
    <div ref={rootRef} role="tree" aria-label="Product categories" className="min-h-0 flex-1 overflow-auto" onKeyDown={onKeyDown}>
      {rows.map((r) => {
        const on = r.id === selectedId;
        const archived = !!r.rec.archived_at;
        const base = `grid w-full cursor-pointer grid-cols-[auto_1fr_auto] items-start gap-x-2.5 gap-y-0.5 border-b border-border py-2.5 pr-3 text-left outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand ${
          on ? 'bg-brand-soft shadow-[inset_3px_0_0_var(--brand)]' : 'hover:bg-surface-2'
        } ${archived ? 'opacity-70' : ''}`;
        return (
          <div
            key={r.id}
            data-cat={r.id}
            role="treeitem"
            aria-level={r.level}
            aria-selected={on}
            aria-expanded={r.level === 1 && (r.subs ?? 0) > 0 ? true : undefined}
            tabIndex={on || (!selectedId && r === rows[0]) ? 0 : -1}
            className={`${base} ${r.level === 2 ? 'pl-11' : 'pl-3'}`}
            onClick={() => onSelect(r.id)}
          >
            {r.level === 1 ? (
              <span className="grid size-[22px] place-items-center overflow-hidden rounded-[5px] border border-border-strong bg-surface-2 text-tiny text-fg-subtle">
                {r.rec.mobile_icon_url ? <img src={r.rec.mobile_icon_url} alt="" className="size-full object-cover" /> : '—'}
              </span>
            ) : (
              <span className="text-fg-subtle" aria-hidden>
                ↳
              </span>
            )}
            <div className="min-w-0">
              <div className={`truncate text-ui text-fg ${r.level === 1 ? 'font-semibold' : 'font-medium'}`}>
                {r.rec.name}
                {r.system && <Badge tone="muted" className="ml-1.5 align-middle">system</Badge>}
                {archived && <Badge tone="muted" className="ml-1.5 align-middle">archived</Badge>}
              </div>
              {r.level === 1 && <div className="text-xs text-fg-subtle">{r.subs} sub-categories</div>}
            </div>
            <div className={`num text-right text-ui text-fg ${r.level === 1 ? 'font-semibold' : 'font-medium'}`}>{r.rec.item_count ?? 0}</div>
          </div>
        );
      })}
    </div>
  );
}
