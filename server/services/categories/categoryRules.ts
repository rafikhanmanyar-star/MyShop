/**
 * WP-20 — pure rules for the two-level product category tree (main + sub).
 * No database access: the service loads rows, asks these functions what is allowed and what to change,
 * then applies the plan in one transaction. Kept pure so every rule has a unit test.
 */

/** Value the API accepts for "no category" (products show as Uncategorised). */
export const UNCATEGORISED_ID = 'uncategorised';

export interface CategoryRow {
  id: string;
  name: string;
  parent_id: string | null;
  archived_at?: string | Date | null;
  merged_into_id?: string | null;
}

export class CategoryRuleError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CategoryRuleError';
  }
}

const MAX_NAME = 80;

export function normaliseName(raw: unknown): string {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new CategoryRuleError('Category name is required.');
  if (name.length > MAX_NAME) throw new CategoryRuleError(`Category name must be ${MAX_NAME} characters or fewer.`);
  return name;
}

const isActive = (c: CategoryRow) => !c.archived_at;
const byId = (rows: CategoryRow[], id: string | null | undefined) => (id ? rows.find((r) => r.id === id) : undefined);

export function subsOf(rows: CategoryRow[], mainId: string): CategoryRow[] {
  return rows.filter((r) => r.parent_id === mainId);
}

/** Name must be unique (case-insensitive) among active siblings under the same parent. */
export function assertNoSiblingClash(rows: CategoryRow[], name: string, parentId: string | null, excludeId?: string) {
  const key = name.toLocaleLowerCase();
  const clash = rows.find(
    (r) => isActive(r) && r.id !== excludeId && (r.parent_id ?? null) === (parentId ?? null) && r.name.toLocaleLowerCase() === key
  );
  if (clash) {
    throw new CategoryRuleError(
      parentId ? `“${clash.name}” already exists under this main category.` : `A main category called “${clash.name}” already exists.`
    );
  }
}

/** A parent must be an active main category (two levels only). */
export function assertValidParent(rows: CategoryRow[], parentId: string | null, childId?: string) {
  if (!parentId) return;
  if (childId && parentId === childId) throw new CategoryRuleError('A category cannot be its own parent.');
  const parent = byId(rows, parentId);
  if (!parent || !isActive(parent)) throw new CategoryRuleError('Main category not found or archived.');
  if (parent.parent_id) throw new CategoryRuleError('Sub-categories cannot have sub-categories (two levels only).');
}

/** Create: validated name + parent. */
export function planCreate(rows: CategoryRow[], input: { name: unknown; parentId?: string | null }) {
  const name = normaliseName(input.name);
  const parentId = input.parentId || null;
  assertValidParent(rows, parentId);
  assertNoSiblingClash(rows, name, parentId);
  return { name, parentId };
}

/** Rename and/or move (change parent). A main that has sub-categories cannot become a sub. */
export function planUpdate(
  rows: CategoryRow[],
  id: string,
  input: { name?: unknown; parentId?: string | null; hasParentId: boolean }
) {
  const current = byId(rows, id);
  if (!current) throw notFound();
  const name = input.name === undefined ? current.name : normaliseName(input.name);
  const parentId = input.hasParentId ? input.parentId || null : current.parent_id;
  if (input.hasParentId && parentId !== current.parent_id) {
    if (parentId && subsOf(rows, id).some(isActive)) {
      throw new CategoryRuleError('A main category with sub-categories cannot be moved under another main category.');
    }
    assertValidParent(rows, parentId, id);
  }
  assertNoSiblingClash(rows, name, parentId, id);
  return { name, parentId, parentChanged: parentId !== current.parent_id };
}

/** Where a product ends up when it is put "into" a category (main → main only; sub → its main + sub). */
export function assignmentFor(rows: CategoryRow[], targetId: string | null): { categoryId: string | null; subcategoryId: string | null } {
  if (!targetId || targetId === UNCATEGORISED_ID) return { categoryId: null, subcategoryId: null };
  const target = byId(rows, targetId);
  if (!target || !isActive(target)) throw new CategoryRuleError('Target category not found or archived.');
  return target.parent_id
    ? { categoryId: target.parent_id, subcategoryId: target.id }
    : { categoryId: target.id, subcategoryId: null };
}

export interface MergePlan {
  sourceId: string;
  targetId: string;
  /** Products currently filed under `from` (as main or as sub) move to the assignment. */
  productMoves: { from: string; asSub: boolean; to: { categoryId: string | null; subcategoryId: string | null } }[];
  /** Main → main: every product filed under the source main moves to the target main, keeping its sub. */
  mainMove?: { from: string; to: string };
  /** Subs of a merged main that move under the target main. */
  reparent: { id: string; parentId: string }[];
  /** Subs of a merged main that clash by name with a sub of the target: merged into it and archived. */
  alsoArchive: string[];
  archive: string[];
}

/**
 * Merge `sourceId` into `targetId`. Rules (owner decision 6):
 *  - never into itself, an archived category, or one of its own subs;
 *  - a main merges only into another main (its subs move along);
 *  - a sub merges into a sub (items take that sub and its main) or into a main (items keep only the main).
 */
export function planMerge(rows: CategoryRow[], sourceId: string, targetId: string): MergePlan {
  const source = byId(rows, sourceId);
  if (!source) throw notFound();
  if (!isActive(source)) throw new CategoryRuleError('This category is archived. Restore it before merging.');
  if (!targetId || targetId === sourceId) throw new CategoryRuleError('Choose a different category to keep.');
  const target = byId(rows, targetId);
  if (!target || !isActive(target)) throw new CategoryRuleError('The category to keep was not found or is archived.');

  const plan: MergePlan = { sourceId, targetId, productMoves: [], reparent: [], alsoArchive: [], archive: [sourceId] };

  if (!source.parent_id) {
    if (target.parent_id) {
      throw new CategoryRuleError(
        target.parent_id === source.id
          ? 'A main category cannot be merged into one of its own sub-categories.'
          : 'A main category can only be merged into another main category.'
      );
    }
    plan.mainMove = { from: source.id, to: target.id };
    const targetSubs = subsOf(rows, target.id).filter(isActive);
    for (const sub of subsOf(rows, source.id).filter(isActive)) {
      const twin = targetSubs.find((t) => t.name.toLocaleLowerCase() === sub.name.toLocaleLowerCase());
      if (twin) {
        plan.productMoves.push({ from: sub.id, asSub: true, to: { categoryId: target.id, subcategoryId: twin.id } });
        plan.alsoArchive.push(sub.id);
      } else {
        plan.reparent.push({ id: sub.id, parentId: target.id });
      }
    }
    return plan;
  }

  plan.productMoves.push({ from: source.id, asSub: true, to: assignmentFor(rows, target.id) });
  return plan;
}

export interface ArchivePlan {
  archive: string[];
  productMoves: { from: string; asSub: boolean; to: { categoryId: string | null; subcategoryId: string | null } }[];
}

/**
 * Archive a category (never delete). Items must be moved first when there are any; a main's subs are archived with it
 * and their items go to the same destination.
 */
export function planArchive(rows: CategoryRow[], id: string, itemCount: number, moveItemsTo?: string | null): ArchivePlan {
  const source = byId(rows, id);
  if (!source) throw notFound();
  if (!isActive(source)) throw new CategoryRuleError('This category is already archived.');
  const subs = source.parent_id ? [] : subsOf(rows, id).filter(isActive);
  const archive = [id, ...subs.map((s) => s.id)];
  if (itemCount <= 0) return { archive, productMoves: [] };
  if (moveItemsTo === undefined) throw new CategoryRuleError('This category still has items. Choose where they go first.');
  if (moveItemsTo && archive.includes(moveItemsTo)) {
    throw new CategoryRuleError('Items cannot move into the category being archived.');
  }
  const to = assignmentFor(rows, moveItemsTo ?? null);
  const productMoves = source.parent_id
    ? [{ from: id, asSub: true, to }]
    : [{ from: id, asSub: false, to }, ...subs.map((s) => ({ from: s.id, asSub: true, to }))];
  return { archive, productMoves };
}

/** Restore: an archived sub can only come back while its main is active. */
export function assertCanRestore(rows: CategoryRow[], id: string) {
  const c = byId(rows, id);
  if (!c) throw notFound();
  if (isActive(c)) throw new CategoryRuleError('This category is not archived.');
  if (c.parent_id) {
    const parent = byId(rows, c.parent_id);
    if (!parent || !isActive(parent)) throw new CategoryRuleError('Restore its main category first.');
  }
  assertNoSiblingClash(rows, c.name, c.parent_id, c.id);
}

function notFound() {
  const err = new CategoryRuleError('Category not found.');
  err.statusCode = 404;
  return err;
}

/** Active category with this name (case-insensitive) under `parentId` (null = mains). Used by imports. */
export function findByName(rows: CategoryRow[], name: string, parentId: string | null): CategoryRow | undefined {
  const key = name.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  if (!key) return undefined;
  return rows.find((r) => isActive(r) && (r.parent_id ?? null) === parentId && r.name.toLocaleLowerCase() === key);
}
