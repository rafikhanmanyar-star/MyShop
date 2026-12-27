/**
 * WP-08 Option B quick picks (collapsible, Ctrl+G, remembered on this PC): Fast moving, Favorites, Low stock, then the
 * category tree through WP-20's CategoryRail (contract unchanged); a horizontal row of tiles.
 */
import React from 'react';
import CategoryRail from '../../../categories/CategoryRail';
import { useCategoryTree } from '../../../categories/useCategoryTree';
import Chip from '../../../ui/Chip';
import type { POSProduct } from '../../../../types/pos';
import Kbd from './Kbd';

export type PickKind = 'fast' | 'favorites' | 'low' | 'category';

interface Props {
  open: boolean;
  onToggle: () => void;
  kind: PickKind;
  category: string;
  onKind: (k: PickKind) => void;
  onCategory: (id: string) => void;
  tiles: POSProduct[];
  onAdd: (p: POSProduct) => void;
}

export default function QuickPicks(p: Props) {
  const { tree } = useCategoryTree();
  return (
    <div className="border-t border-border bg-surface-1" data-testid="pos-picks">
      <div className="flex flex-wrap items-start gap-1.5 px-3 py-2">
        <span className="mr-1 mt-1 text-caption font-bold">Quick picks</span>
        <Chip selected={p.kind === 'fast'} onToggle={() => p.onKind('fast')}>Fast moving</Chip>
        <Chip selected={p.kind === 'favorites'} onToggle={() => p.onKind('favorites')}>Favorites</Chip>
        <Chip selected={p.kind === 'low'} onToggle={() => p.onKind('low')}>Low stock</Chip>
        {p.open && (
          <CategoryRail
            className="min-w-0 flex-1"
            tree={tree}
            value={p.kind === 'category' ? p.category : ''}
            onChange={(id) => { if (id) { p.onKind('category'); p.onCategory(id); } else p.onKind('fast'); }}
          />
        )}
        <button type="button" onClick={p.onToggle} className="ml-auto rounded-lg px-2 py-1 text-caption font-semibold text-fg-muted hover:bg-surface-3" aria-expanded={p.open}>
          {p.open ? 'Hide ▾' : 'Show ▴'} <Kbd>Ctrl G</Kbd>
        </button>
      </div>
      {p.open && (
        <div className="flex gap-2 overflow-x-auto px-3 pb-3" style={{ scrollSnapType: 'x proximity' }}>
          {p.tiles.length ? p.tiles.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={t.stockLevel <= 0}
              onClick={() => p.onAdd(t)}
              className="flex w-[118px] flex-none flex-col gap-1 rounded-xl border border-border bg-surface-1 p-2 text-left shadow-sm hover:border-brand disabled:cursor-not-allowed disabled:opacity-45"
              style={{ scrollSnapAlign: 'start' }}
            >
              <div className="h-[58px] overflow-hidden rounded-lg bg-surface-3">{t.imageUrl && <img src={t.imageUrl} alt="" className="h-full w-full object-cover" />}</div>
              <div className="truncate text-caption font-semibold">{t.name}</div>
              <div className="font-mono text-meta font-bold text-brand">Rs {t.price.toLocaleString()}</div>
              <div className="text-micro text-fg-subtle">{t.stockLevel <= 0 ? 'Out of stock' : `${t.stockLevel} in stock`}</div>
            </button>
          )) : <div className="py-3 text-caption text-fg-subtle">Nothing here yet.</div>}
        </div>
      )}
    </div>
  );
}
