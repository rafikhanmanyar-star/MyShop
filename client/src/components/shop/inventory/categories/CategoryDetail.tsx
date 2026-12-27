import React, { useMemo, useState } from 'react';
import Button from '../../../ui/Button';
import KpiTile from '../../../ui/KpiTile';
import type { CategoryStats } from '../../../../services/shopApi';
import type { InventoryItem } from '../../../../types/inventory';
import { isCloud } from '../../../../config/edition';
import { UNCATEGORISED, categoryLabel, findNode, matchesCategory, type CategoryNode } from '../../../categories/categoryTree';

/**
 * WP-20 — Categories tab detail pane (prototype v11 `.split .detail`, captures c01/c02): header with the
 * action row, four KPI tiles (items, sales 30 days, stock value, low/out) and the item list with Move.
 */
export type CategoryAction = 'sub' | 'edit' | 'move' | 'merge' | 'assign' | 'archive' | 'restore';

interface Props {
  tree: CategoryNode[];
  selectedId: string;
  itemCount: number;
  stats: CategoryStats | null;
  items: InventoryItem[];
  canManage: boolean;
  onAction: (a: CategoryAction, productId?: string) => void;
}

const rs = (n: number) => `Rs ${Math.round(n).toLocaleString('en-US')}`;
const PAGE = 50;

export default function CategoryDetail({ tree, selectedId, itemCount, stats, items, canManage, onAction }: Props) {
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const unc = selectedId === UNCATEGORISED;
  const hit = unc ? null : findNode(tree, selectedId);
  const node = hit?.node;
  const archived = !!node?.archived_at;

  const inCategory = useMemo(() => items.filter((i) => matchesCategory(i, selectedId)), [items, selectedId]);
  const shown = useMemo(() => {
    const k = q.trim().toLocaleLowerCase();
    return k
      ? inCategory.filter((i) => i.name.toLocaleLowerCase().includes(k) || (i.barcode ?? '').includes(k) || i.sku.toLocaleLowerCase().includes(k))
      : inCategory;
  }, [inCategory, q]);

  if (!unc && !hit) return <div className="grid flex-1 place-items-center bg-bg p-[30px] text-fg-subtle">Choose a category.</div>;

  const title = unc ? 'Uncategorised' : hit!.isSub ? `${hit!.main.name} › ${node!.name}` : node!.name;
  const usedOn = [
    node?.show_on_pos !== false && 'POS tiles',
    'stock filters',
    node?.show_on_reports !== false && 'reports',
    isCloud() && node?.show_on_mobile !== false && 'mobile app',
  ].filter(Boolean);
  const subtitle = [
    unc ? 'System' : hit!.isSub ? 'Sub-category' : 'Main category',
    `${itemCount} items`,
    !unc && !hit!.isSub ? `${hit!.main.subs.length} sub-categories` : null,
    archived ? 'archived' : `used on ${usedOn.join(', ')}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg" aria-label={`${title} details`}>
      <header className="flex flex-wrap items-center gap-3.5 border-b border-border bg-surface-1 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-title font-semibold text-fg">{title}</h2>
          <p className="text-xs text-fg-subtle">{subtitle}</p>
        </div>
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            {archived ? (
              <Button onClick={() => onAction('restore')}>Restore</Button>
            ) : (
              <>
                {!unc && !hit!.isSub && <Button onClick={() => onAction('sub')}>+ Sub-category</Button>}
                {!unc && (
                  <Button variant="secondary" onClick={() => onAction('edit')}>
                    Rename / icon
                  </Button>
                )}
                {!unc && hit!.isSub && (
                  <Button variant="secondary" onClick={() => onAction('move')}>
                    Move to…
                  </Button>
                )}
                {!unc && (
                  <Button variant="secondary" onClick={() => onAction('merge')}>
                    Merge into…
                  </Button>
                )}
                <Button variant="ghost" onClick={() => onAction('assign')}>
                  Assign items
                </Button>
                {!unc && (
                  <Button variant="ghost" onClick={() => onAction('archive')}>
                    Archive
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-4 py-3.5">
        <div className="mb-3 grid grid-cols-1 gap-2.5 min-[601px]:grid-cols-2 min-[1101px]:grid-cols-4">
          <KpiTile label="Items" value={stats ? stats.items : '—'} hint="active in this category" />
          <KpiTile label="Sales · 30 days" value={stats ? rs(stats.sales30d) : '—'} hint={stats ? `share ${stats.itemSharePct}% of items` : ''} />
          <KpiTile label="Stock value" value={stats ? rs(stats.stockValue) : '—'} hint="at cost" />
          <KpiTile label="Low / out" value={stats ? `${stats.lowCount} · ${stats.outCount}` : '—'} hint="need reorder" />
        </div>

        <div className="card overflow-hidden">
          <div className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 py-3">
            <h3 className="text-ui font-semibold text-fg">Items</h3>
            <span className="text-xs text-fg-subtle">
              {Math.min(limit, shown.length)} shown of {itemCount}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              <input
                className="input w-[200px]"
                placeholder="Search in category…"
                aria-label="Search in category"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setLimit(PAGE);
                }}
              />
              <Button size="sm" variant="secondary" disabled title="Label printing arrives with WP-11 (printing & hardware)">
                Print labels
              </Button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  {['Item', 'Barcode', 'Category', 'Price', 'Stock', ''].map((h, i) => (
                    <th
                      key={i}
                      scope="col"
                      className={`border-b border-border bg-surface-2 px-3 py-2.5 text-xs font-semibold text-fg-muted ${i >= 3 && i <= 4 ? 'text-right' : 'text-left'}`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, limit).map((i) => (
                  <tr key={i.id} className="border-b border-border last:border-b-0">
                    <td className="px-3 py-2.5 font-semibold text-fg">{i.name}</td>
                    <td className="num px-3 py-2.5 text-fg">{i.barcode || '—'}</td>
                    <td className="px-3 py-2.5 text-xs text-fg-subtle">{categoryLabel(tree, i.category, i.subcategoryId)}</td>
                    <td className="num px-3 py-2.5 text-right text-fg">{String(Math.round(i.retailPrice * 100) / 100)}</td>
                    <td className="num px-3 py-2.5 text-right text-fg">{i.onHand}</td>
                    <td className="px-3 py-2.5 text-right">
                      {canManage && !archived && (
                        <Button size="sm" variant="ghost" onClick={() => onAction('assign', i.id)} aria-label={`Move ${i.name}`}>
                          Move
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-[30px] text-center text-fg-subtle">
                      {q ? 'No items match.' : 'No items in this category yet.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {shown.length > limit && (
            <div className="border-t border-border px-4 py-2.5 text-center">
              <Button size="sm" variant="ghost" onClick={() => setLimit((l) => l + PAGE)}>
                Show more ({shown.length - limit} more)
              </Button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
