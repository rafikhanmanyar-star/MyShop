/**
 * WP-20 — shared product-category tree (main + sub) used by every picker placement, the Categories tab
 * and the POS rail. Pure functions only (unit-tested).
 */

/** Value for "no category" in pickers and API bodies (products show as Uncategorised / "General"). */
export const UNCATEGORISED = 'uncategorised';
/** Picker option that opens the create dialog. */
export const NEW_CATEGORY = '__new';

export interface CategoryRecord {
  id: string;
  name: string;
  parent_id?: string | null;
  mobile_icon_url?: string | null;
  sort_order?: number;
  archived_at?: string | null;
  merged_into_id?: string | null;
  show_on_pos?: boolean;
  show_on_reports?: boolean;
  show_on_mobile?: boolean;
  item_count?: number;
  created_at?: string;
}

export interface CategoryNode extends CategoryRecord {
  subs: CategoryRecord[];
}

export type ShowOnContext = 'pos' | 'reports' | 'mobile';

/** Owner's order: sort_order, then the order categories were created (prototype v11 tree), then name. */
const byOrder = (a: CategoryRecord, b: CategoryRecord) =>
  (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
  String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) ||
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/** Two-level tree in the owner's order (see byOrder). Subs whose main is missing are shown as mains. */
export function buildTree(rows: CategoryRecord[], opts: { includeArchived?: boolean } = {}): CategoryNode[] {
  const visible = rows.filter((r) => opts.includeArchived || !r.archived_at);
  const ids = new Set(visible.map((r) => r.id));
  const mains = visible.filter((r) => !r.parent_id || !ids.has(r.parent_id));
  return mains
    .map((m) => ({ ...m, subs: visible.filter((s) => s.parent_id === m.id).sort(byOrder) }))
    .sort(byOrder);
}

const shown = (r: CategoryRecord, ctx?: ShowOnContext) =>
  !ctx || (ctx === 'pos' ? r.show_on_pos : ctx === 'reports' ? r.show_on_reports : r.show_on_mobile) !== false;

/** Tree limited to categories shown on a surface ("Show on"); a sub needs its main shown too. */
export function treeFor(tree: CategoryNode[], ctx?: ShowOnContext): CategoryNode[] {
  if (!ctx) return tree;
  return tree.filter((m) => shown(m, ctx)).map((m) => ({ ...m, subs: m.subs.filter((s) => shown(s, ctx)) }));
}

export interface PickerOption {
  value: string;
  label: string;
}
export interface PickerGroup {
  label: string;
  options: PickerOption[];
}

const NBSP2 = '  ';

/**
 * Options for the shared native `<select>` (prototype `prodCatSelect`): one optgroup per main with
 * "Main (main)" (form) / "Main (all)" (filter) then its subs indented by two spaces.
 */
export function pickerGroups(
  tree: CategoryNode[],
  mode: 'form' | 'filter',
  opts: { exclude?: string[]; includeUncategorised?: boolean } = {}
): PickerGroup[] {
  const exclude = new Set(opts.exclude ?? []);
  const groups: PickerGroup[] = tree
    .filter((m) => !exclude.has(m.id) || m.subs.some((s) => !exclude.has(s.id)))
    .map((m) => ({
      label: m.name,
      options: [
        ...(exclude.has(m.id) ? [] : [{ value: m.id, label: `${m.name} (${mode === 'form' ? 'main' : 'all'})` }]),
        ...m.subs.filter((s) => !exclude.has(s.id)).map((s) => ({ value: s.id, label: `${NBSP2}${s.name}` })),
      ],
    }));
  if (opts.includeUncategorised !== false && !exclude.has(UNCATEGORISED)) {
    groups.push({ label: 'Uncategorised', options: [{ value: UNCATEGORISED, label: 'Uncategorised (main)' }] });
  }
  return groups;
}

/** Product fields ↔ picker value. `General` is the legacy client value for "no category". */
export function valueFromProduct(category: string | null | undefined, subcategoryId?: string | null): string {
  if (subcategoryId) return subcategoryId;
  if (!category || category === 'General') return UNCATEGORISED;
  return category;
}

export function assignmentFor(tree: CategoryNode[], value: string): { categoryId: string | null; subcategoryId: string | null } {
  if (!value || value === UNCATEGORISED) return { categoryId: null, subcategoryId: null };
  for (const m of tree) {
    if (m.id === value) return { categoryId: m.id, subcategoryId: null };
    const s = m.subs.find((x) => x.id === value);
    if (s) return { categoryId: m.id, subcategoryId: s.id };
  }
  return { categoryId: value, subcategoryId: null };
}

/** Filter-mode match: a main includes its subs; a sub matches only itself; '' = all. */
export function matchesCategory(
  item: { category?: string | null; subcategoryId?: string | null },
  value: string
): boolean {
  if (!value) return true;
  if (value === UNCATEGORISED) return !item.category || item.category === 'General';
  return item.category === value || item.subcategoryId === value;
}

export function findNode(tree: CategoryNode[], id: string): { node: CategoryRecord; main: CategoryNode; isSub: boolean } | null {
  for (const m of tree) {
    if (m.id === id) return { node: m, main: m, isSub: false };
    const s = m.subs.find((x) => x.id === id);
    if (s) return { node: s, main: m, isSub: true };
  }
  return null;
}

/** "Grocery › Tea & coffee" (prototype catName). */
export function categoryLabel(tree: CategoryNode[], category?: string | null, subcategoryId?: string | null): string {
  const value = valueFromProduct(category, subcategoryId);
  if (value === UNCATEGORISED) return 'Uncategorised';
  const hit = findNode(tree, value);
  if (!hit) return '—';
  return hit.isSub ? `${hit.main.name} › ${hit.node.name}` : hit.node.name;
}

/** Merge targets (owner decision 6): never the source; a main only into another main; never into its own subs. */
export function mergeExclusions(tree: CategoryNode[], sourceId: string): string[] {
  const hit = findNode(tree, sourceId);
  if (!hit) return [sourceId];
  if (hit.isSub) return [sourceId, UNCATEGORISED];
  return [sourceId, UNCATEGORISED, ...tree.flatMap((m) => m.subs.map((s) => s.id))];
}

/** Search: a main stays when it or any sub matches; subs are listed when they or their main match. */
export function searchTree(tree: CategoryNode[], q: string): CategoryNode[] {
  const k = q.trim().toLocaleLowerCase();
  if (!k) return tree;
  return tree
    .filter((m) => m.name.toLocaleLowerCase().includes(k) || m.subs.some((s) => s.name.toLocaleLowerCase().includes(k)))
    .map((m) =>
      m.name.toLocaleLowerCase().includes(k) ? m : { ...m, subs: m.subs.filter((s) => s.name.toLocaleLowerCase().includes(k)) }
    );
}

/** Flat list limited to "Show on · POS tiles" (for the current POS tree until WP-08 swaps in CategoryRail). */
export function visibleOnPos<T extends CategoryRecord>(rows: T[]): T[] {
  const hidden = new Set(rows.filter((r) => r.show_on_pos === false).map((r) => r.id));
  return rows.filter((r) => !hidden.has(r.id) && !(r.parent_id && hidden.has(r.parent_id)));
}
