import React, { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import CategoryDialog from './CategoryDialog';
import {
  NEW_CATEGORY,
  assignmentFor,
  pickerGroups,
  treeFor,
  type CategoryNode,
  type ShowOnContext,
} from './categoryTree';
import { useCategoryTree } from './useCategoryTree';

/**
 * WP-20 — the one shared product-category picker (prototype v11 `prodCatSelect`): a native `<select>`
 * styled as the Modern input, one optgroup per main category ("Main (main)" then indented subs).
 *
 * - `mode="form"`: choose a category for an item; "+ New category…" (owner only) opens the create dialog
 *   over the current screen and, on Create, selects the new category and returns focus here.
 * - `mode="filter"`: "All categories" first, mains read "Main (all)" and include their subs.
 * - `showOn` limits the tree to categories shown on that surface; `exclude` removes ids (merge targets).
 */
export interface CategoryPickerProps {
  mode: 'form' | 'filter';
  value: string;
  onChange: (value: string, assignment: { categoryId: string | null; subcategoryId: string | null }) => void;
  id?: string;
  className?: string;
  'aria-label'?: string;
  allowCreate?: boolean;
  exclude?: string[];
  showOn?: ShowOnContext;
  includeUncategorised?: boolean;
  disabled?: boolean;
  /** Use a tree the caller already loaded (Categories tab); otherwise the shared hook loads it. */
  tree?: CategoryNode[];
}

const CategoryPicker = forwardRef<HTMLSelectElement, CategoryPickerProps>(function CategoryPicker(
  {
    mode,
    value,
    onChange,
    id,
    className = '',
    allowCreate = mode === 'form',
    exclude,
    showOn,
    includeUncategorised = true,
    disabled,
    tree: treeProp,
    ...aria
  },
  ref
) {
  const shared = useCategoryTree();
  const baseTree = treeProp ?? shared.tree;
  const { user } = useAuth();
  const canCreate = allowCreate && mode === 'form' && user?.role === 'admin';
  const [creating, setCreating] = useState(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  useImperativeHandle(ref, () => selectRef.current as HTMLSelectElement);

  const tree = useMemo(() => treeFor(baseTree, showOn), [baseTree, showOn]);
  const groups = useMemo(() => pickerGroups(tree, mode, { exclude, includeUncategorised }), [tree, mode, exclude, includeUncategorised]);
  const known = useMemo(() => new Set(groups.flatMap((g) => g.options.map((o) => o.value))), [groups]);

  const handle = (next: string) => {
    if (next === NEW_CATEGORY) {
      setCreating(true);
      return;
    }
    onChange(next, assignmentFor(baseTree, next));
  };

  return (
    <>
      <select
        ref={selectRef}
        id={id}
        className={`input ${className}`}
        value={!value ? '' : known.has(value) ? value : mode === 'form' ? '__unknown' : ''}
        disabled={disabled}
        onChange={(e) => handle(e.target.value)}
        {...aria}
      >
        {mode === 'filter' && <option value="">All categories</option>}
        {value && !known.has(value) && mode === 'form' && <option value="__unknown">—</option>}
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </optgroup>
        ))}
        {canCreate && <option value={NEW_CATEGORY}>+ New category…</option>}
      </select>
      {canCreate && (
        <CategoryDialog
          open={creating}
          kind="any"
          tree={baseTree}
          targetId={value}
          onClose={() => {
            setCreating(false);
            requestAnimationFrame(() => selectRef.current?.focus());
          }}
          onSaved={(newId, parentId) => {
            // The shared tree reloads on the change event; the caller gets the new id right away.
            onChange(newId, parentId ? { categoryId: parentId, subcategoryId: newId } : { categoryId: newId, subcategoryId: null });
          }}
        />
      )}
    </>
  );
});

export default CategoryPicker;
