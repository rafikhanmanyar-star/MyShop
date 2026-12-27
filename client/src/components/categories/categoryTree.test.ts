import { describe, expect, it } from 'vitest';
import {
  UNCATEGORISED,
  assignmentFor,
  buildTree,
  categoryLabel,
  matchesCategory,
  mergeExclusions,
  pickerGroups,
  searchTree,
  treeFor,
  valueFromProduct,
  visibleOnPos,
  type CategoryRecord,
} from './categoryTree';

const rows: CategoryRecord[] = [
  { id: 'dairy', name: 'Dairy & bakery' },
  { id: 'grocery', name: 'Grocery' },
  { id: 'tea', name: 'Tea & coffee', parent_id: 'grocery' },
  { id: 'spices', name: 'Spices & masala', parent_id: 'grocery' },
  { id: 'milk', name: 'Milk & cream', parent_id: 'dairy', show_on_reports: false },
  { id: 'frozen', name: 'Frozen', show_on_pos: false },
  { id: 'old', name: 'Old', archived_at: '2026-09-01' },
];
const tree = buildTree(rows);

describe('tree', () => {
  it('sorts mains and subs by name and leaves archived out unless asked', () => {
    expect(tree.map((m) => m.name)).toEqual(['Dairy & bakery', 'Frozen', 'Grocery']);
    expect(tree[2].subs.map((s) => s.name)).toEqual(['Spices & masala', 'Tea & coffee']);
    expect(buildTree(rows, { includeArchived: true }).map((m) => m.id)).toContain('old');
  });
  it("keeps the owner's order: sort_order, then creation order, then name", () => {
    const t = buildTree([
      { id: 'b', name: 'Beverages', created_at: '2026-01-03' },
      { id: 'g', name: 'Grocery', created_at: '2026-01-01' },
      { id: 'd', name: 'Dairy', created_at: '2026-01-02' },
      { id: 'z', name: 'Zed', created_at: '2026-01-09', sort_order: -1 },
    ]);
    expect(t.map((m) => m.id)).toEqual(['z', 'g', 'd', 'b']);
  });
  it('limits the tree per surface (Show on)', () => {
    expect(treeFor(tree, 'pos').map((m) => m.id)).toEqual(['dairy', 'grocery']);
    expect(treeFor(tree, 'reports').find((m) => m.id === 'dairy')!.subs).toEqual([]);
    expect(visibleOnPos(rows).map((r) => r.id)).not.toContain('frozen');
  });
});

describe('picker options (prototype prodCatSelect)', () => {
  it('form mode: optgroup per main, "Main (main)" then indented subs, Uncategorised last', () => {
    const g = pickerGroups(tree, 'form');
    expect(g.map((x) => x.label)).toEqual(['Dairy & bakery', 'Frozen', 'Grocery', 'Uncategorised']);
    expect(g[2].options.map((o) => o.label)).toEqual(['Grocery (main)', '  Spices & masala', '  Tea & coffee']);
  });
  it('filter mode says "(all)" and exclusions remove options', () => {
    expect(pickerGroups(tree, 'filter')[2].options[0].label).toBe('Grocery (all)');
    const g = pickerGroups(tree, 'form', { exclude: ['grocery', 'tea'], includeUncategorised: false });
    expect(g.find((x) => x.label === 'Grocery')!.options.map((o) => o.value)).toEqual(['spices']);
    expect(g.some((x) => x.label === 'Uncategorised')).toBe(false);
  });
});

describe('values, assignment and filters', () => {
  it('maps product fields to the picker value and back', () => {
    expect(valueFromProduct('General')).toBe(UNCATEGORISED);
    expect(valueFromProduct('grocery', 'tea')).toBe('tea');
    expect(assignmentFor(tree, 'tea')).toEqual({ categoryId: 'grocery', subcategoryId: 'tea' });
    expect(assignmentFor(tree, 'grocery')).toEqual({ categoryId: 'grocery', subcategoryId: null });
    expect(assignmentFor(tree, UNCATEGORISED)).toEqual({ categoryId: null, subcategoryId: null });
  });
  it('a main filter includes its subs; a sub filter matches only itself', () => {
    const teaItem = { category: 'grocery', subcategoryId: 'tea' };
    expect(matchesCategory(teaItem, 'grocery')).toBe(true);
    expect(matchesCategory(teaItem, 'tea')).toBe(true);
    expect(matchesCategory(teaItem, 'spices')).toBe(false);
    expect(matchesCategory({ category: 'General' }, UNCATEGORISED)).toBe(true);
    expect(matchesCategory(teaItem, '')).toBe(true);
  });
  it('labels read "Main › Sub"', () => {
    expect(categoryLabel(tree, 'grocery', 'tea')).toBe('Grocery › Tea & coffee');
    expect(categoryLabel(tree, 'General')).toBe('Uncategorised');
  });
});

describe('merge targets (owner decision 6) and search', () => {
  it('a main can only merge into another main; nothing merges into itself', () => {
    const ex = mergeExclusions(tree, 'grocery');
    expect(ex).toEqual(expect.arrayContaining(['grocery', 'tea', 'spices', 'milk', UNCATEGORISED]));
    expect(ex).not.toContain('dairy');
    expect(mergeExclusions(tree, 'tea')).toEqual(['tea', UNCATEGORISED]);
  });
  it('search keeps a main when a sub matches and lists only matching subs', () => {
    expect(searchTree(tree, 'tea').map((m) => [m.id, m.subs.map((s) => s.id)])).toEqual([['grocery', ['tea']]]);
    expect(searchTree(tree, 'groc')[0].subs).toHaveLength(2);
  });
});
