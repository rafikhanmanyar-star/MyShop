import React, { useMemo } from 'react';
import Chip from '../ui/Chip';
import { findNode, treeFor, type CategoryNode } from './categoryTree';

/**
 * WP-20 — POS tiles category rail (prototype v11 capture c11: "All · Grocery · Dairy & bakery · …").
 * Same tree as every other picker, limited to "Show on · POS tiles". Choosing a main that has
 * sub-categories shows a second row with its subs (brief §10.5: rail and picker show the same tree).
 * WP-08 places it on the POS tiles view; WP-20 ships it with tests.
 *
 * Keyboard: chips are buttons (Tab reaches each); ←/→ also move between chips, Home/End jump.
 */
export interface CategoryRailProps {
  tree: CategoryNode[];
  /** '' = All; otherwise a main or sub id. */
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

function rovingKeys(e: React.KeyboardEvent<HTMLDivElement>) {
  const chips = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
  const i = chips.indexOf(document.activeElement as HTMLButtonElement);
  if (i < 0) return;
  const next =
    e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? chips.length - 1 : null;
  if (next == null) return;
  e.preventDefault();
  chips[(next + chips.length) % chips.length]?.focus();
}

export default function CategoryRail({ tree: fullTree, value, onChange, className = '' }: CategoryRailProps) {
  const tree = useMemo(() => treeFor(fullTree, 'pos'), [fullTree]);
  const hit = value ? findNode(tree, value) : null;
  const activeMain = hit?.main ?? null;

  return (
    <div className={`flex flex-col gap-1.5 ${className}`}>
      <div role="toolbar" aria-label="Categories" className="flex flex-wrap gap-1.5" onKeyDown={rovingKeys}>
        <Chip selected={!value} onToggle={() => onChange('')}>
          All
        </Chip>
        {tree.map((m) => (
          <Chip key={m.id} selected={activeMain?.id === m.id} onToggle={() => onChange(m.id)}>
            {m.name}
          </Chip>
        ))}
      </div>
      {activeMain && activeMain.subs.length > 0 && (
        <div role="toolbar" aria-label={`${activeMain.name} sub-categories`} className="flex flex-wrap gap-1.5" onKeyDown={rovingKeys}>
          {activeMain.subs.map((s) => (
            <Chip key={s.id} selected={value === s.id} onToggle={() => onChange(s.id)}>
              {s.name}
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}
