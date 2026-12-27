/**
 * WP-20 — category handling for the Excel SKU import (D13: "imported items keep their categories").
 * Resolves `Category` / `Subcategory` names to ids; creates missing ones only when the importer is the owner
 * (owner decision 2). Other importers get a per-row warning and the item is imported without that category.
 */
import { findByName, type CategoryRow } from './categoryRules.js';
import { getCategoryService } from './categoryService.js';

export interface ImportCategoryWarning {
  row: number;
  field: string;
  message: string;
}

export interface CategoryImportOutcome {
  created: string[];
  warnings: ImportCategoryWarning[];
}

type Row = { excelRow: number; main: string; sub: string; target: { category_id: string | null; subcategory_id: string | null } };

export async function resolveImportCategories(
  tenantId: string,
  existing: CategoryRow[],
  rows: Row[],
  canCreate: boolean,
  /** uat.32: create missing categories inside the import's transaction. */
  tx?: any
): Promise<CategoryImportOutcome> {
  const all = [...existing];
  const created: string[] = [];
  const warnings: ImportCategoryWarning[] = [];
  const service = getCategoryService();

  const ensure = async (name: string, parentId: string | null): Promise<string | null> => {
    const hit = findByName(all, name, parentId);
    if (hit) return hit.id;
    if (!canCreate) return null;
    const id = await service.create(tenantId, { name, parentId }, tx);
    all.push({ id, name: name.replace(/\s+/g, ' ').trim(), parent_id: parentId });
    created.push(parentId ? `${all.find((r) => r.id === parentId)?.name ?? ''} › ${name}` : name);
    return id;
  };

  for (const r of rows) {
    if (!r.main) {
      if (r.sub) warnings.push({ row: r.excelRow, field: 'Subcategory', message: 'Subcategory given without a Category; imported without a category.' });
      continue;
    }
    const mainId = await ensure(r.main, null);
    if (!mainId) {
      warnings.push({
        row: r.excelRow,
        field: 'Category',
        message: `Category “${r.main}” not found. Only the owner can create categories; imported without a category.`,
      });
      continue;
    }
    r.target.category_id = mainId;
    if (!r.sub) continue;
    const subId = await ensure(r.sub, mainId);
    if (!subId) {
      warnings.push({
        row: r.excelRow,
        field: 'Subcategory',
        message: `Sub-category “${r.sub}” not found under “${r.main}”. Only the owner can create categories; imported under the main category.`,
      });
      continue;
    }
    r.target.subcategory_id = subId;
  }
  return { created, warnings };
}
