import { describe, expect, it } from 'vitest';
import {
  UNCATEGORISED_ID,
  assertCanRestore,
  assignmentFor,
  findByName,
  normaliseName,
  planArchive,
  planCreate,
  planMerge,
  planUpdate,
  type CategoryRow,
} from './categoryRules';

const rows = (): CategoryRow[] => [
  { id: 'grocery', name: 'Grocery', parent_id: null },
  { id: 'tea', name: 'Tea & coffee', parent_id: 'grocery' },
  { id: 'snacks', name: 'Snacks & biscuits', parent_id: 'grocery' },
  { id: 'dairy', name: 'Dairy & bakery', parent_id: null },
  { id: 'milk', name: 'Milk & cream', parent_id: 'dairy' },
  { id: 'dsnacks', name: 'snacks & BISCUITS', parent_id: 'dairy' },
  { id: 'frozen', name: 'Frozen', parent_id: null },
  { id: 'old', name: 'Old stock', parent_id: null, archived_at: '2026-09-01' },
];

describe('names and create', () => {
  it('normalises whitespace and rejects empty / long names', () => {
    expect(normaliseName('  Baby   care ')).toBe('Baby care');
    expect(() => normaliseName('   ')).toThrow(/required/);
    expect(() => normaliseName('x'.repeat(81))).toThrow(/80/);
  });
  it('rejects a sibling with the same name (case-insensitive) but allows it under another parent', () => {
    expect(() => planCreate(rows(), { name: 'grocery' })).toThrow(/already exists/);
    expect(() => planCreate(rows(), { name: 'TEA & COFFEE', parentId: 'grocery' })).toThrow(/already exists/);
    expect(planCreate(rows(), { name: 'Tea & coffee', parentId: 'dairy' })).toEqual({ name: 'Tea & coffee', parentId: 'dairy' });
  });
  it('allows an archived name to be reused', () => {
    expect(planCreate(rows(), { name: 'Old stock' }).name).toBe('Old stock');
  });
  it('keeps two levels only and refuses archived parents', () => {
    expect(() => planCreate(rows(), { name: 'Green tea', parentId: 'tea' })).toThrow(/two levels/);
    expect(() => planCreate(rows(), { name: 'X', parentId: 'old' })).toThrow(/archived/);
  });
});

describe('update / move', () => {
  it('moves a sub to another main', () => {
    expect(planUpdate(rows(), 'tea', { parentId: 'dairy', hasParentId: true })).toEqual({
      name: 'Tea & coffee',
      parentId: 'dairy',
      parentChanged: true,
    });
  });
  it('refuses to put a main that has subs under another main, or a category under itself', () => {
    expect(() => planUpdate(rows(), 'grocery', { parentId: 'dairy', hasParentId: true })).toThrow(/with sub-categories/);
    expect(() => planUpdate(rows(), 'frozen', { parentId: 'frozen', hasParentId: true })).toThrow(/own parent/);
  });
  it('rename without parent change keeps the parent', () => {
    expect(planUpdate(rows(), 'milk', { name: 'Milk', hasParentId: false })).toEqual({
      name: 'Milk',
      parentId: 'dairy',
      parentChanged: false,
    });
  });
  it('rejects a rename that clashes with a sibling', () => {
    expect(() => planUpdate(rows(), 'tea', { name: 'snacks & biscuits', hasParentId: false })).toThrow(/already exists/);
  });
});

describe('assignment', () => {
  it('main → main only; sub → its main + sub; uncategorised → none', () => {
    expect(assignmentFor(rows(), 'grocery')).toEqual({ categoryId: 'grocery', subcategoryId: null });
    expect(assignmentFor(rows(), 'tea')).toEqual({ categoryId: 'grocery', subcategoryId: 'tea' });
    expect(assignmentFor(rows(), UNCATEGORISED_ID)).toEqual({ categoryId: null, subcategoryId: null });
    expect(() => assignmentFor(rows(), 'old')).toThrow(/archived/);
  });
});

describe('merge (owner decision 6)', () => {
  it('prevents self-merge, archived targets and main → own sub / any sub', () => {
    expect(() => planMerge(rows(), 'tea', 'tea')).toThrow(/different/);
    expect(() => planMerge(rows(), 'tea', 'old')).toThrow(/archived/);
    expect(() => planMerge(rows(), 'grocery', 'tea')).toThrow(/own sub-categories/);
    expect(() => planMerge(rows(), 'grocery', 'milk')).toThrow(/another main/);
    expect(() => planMerge(rows(), 'old', 'frozen')).toThrow(/archived/);
  });
  it('sub → sub moves items to that sub and its main, archives the source', () => {
    const p = planMerge(rows(), 'snacks', 'milk');
    expect(p.productMoves).toEqual([{ from: 'snacks', asSub: true, to: { categoryId: 'dairy', subcategoryId: 'milk' } }]);
    expect(p.archive).toEqual(['snacks']);
  });
  it('sub → main keeps only the main', () => {
    expect(planMerge(rows(), 'tea', 'frozen').productMoves[0].to).toEqual({ categoryId: 'frozen', subcategoryId: null });
  });
  it('main → main moves subs along and folds a same-named sub into its twin', () => {
    const p = planMerge(rows(), 'grocery', 'dairy');
    expect(p.mainMove).toEqual({ from: 'grocery', to: 'dairy' });
    expect(p.reparent).toEqual([{ id: 'tea', parentId: 'dairy' }]);
    expect(p.productMoves).toEqual([{ from: 'snacks', asSub: true, to: { categoryId: 'dairy', subcategoryId: 'dsnacks' } }]);
    expect(p.alsoArchive).toEqual(['snacks']);
    expect(p.archive).toEqual(['grocery']);
  });
});

describe('archive / restore', () => {
  it('empty category archives without a destination; a main takes its subs along', () => {
    expect(planArchive(rows(), 'frozen', 0)).toEqual({ archive: ['frozen'], productMoves: [] });
    expect(planArchive(rows(), 'grocery', 0).archive).toEqual(['grocery', 'tea', 'snacks']);
  });
  it('requires a destination when items remain and refuses the category itself or its subs', () => {
    expect(() => planArchive(rows(), 'grocery', 3)).toThrow(/Choose where they go/);
    expect(() => planArchive(rows(), 'grocery', 3, 'tea')).toThrow(/being archived/);
    const p = planArchive(rows(), 'grocery', 3, UNCATEGORISED_ID);
    expect(p.productMoves.map((m) => m.from)).toEqual(['grocery', 'tea', 'snacks']);
    expect(p.productMoves.every((m) => m.to.categoryId === null)).toBe(true);
    expect(planArchive(rows(), 'milk', 2, 'tea').productMoves).toEqual([
      { from: 'milk', asSub: true, to: { categoryId: 'grocery', subcategoryId: 'tea' } },
    ]);
  });
  it('restores only archived categories whose main is active', () => {
    expect(() => assertCanRestore(rows(), 'old')).not.toThrow();
    expect(() => assertCanRestore(rows(), 'frozen')).toThrow(/not archived/);
    const r = [...rows(), { id: 'x', name: 'X', parent_id: 'old', archived_at: '2026-09-02' }];
    expect(() => assertCanRestore(r, 'x')).toThrow(/main category first/);
  });
});

describe('findByName (imports)', () => {
  it('matches active categories case-insensitively under the given parent', () => {
    expect(findByName(rows(), ' grocery ', null)?.id).toBe('grocery');
    expect(findByName(rows(), 'milk & CREAM', 'dairy')?.id).toBe('milk');
    expect(findByName(rows(), 'Milk & cream', 'grocery')).toBeUndefined();
    expect(findByName(rows(), 'Old stock', null)).toBeUndefined();
  });
});
