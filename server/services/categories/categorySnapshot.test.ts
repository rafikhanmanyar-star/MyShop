import { describe, expect, it } from 'vitest';
import { REPORT_CATEGORY_LABEL_SQL, snapshotFromRow } from './categorySnapshot';

const base = { category_id: null, subcategory_id: null, c_name: null, c_parent_id: null, pc_name: null, sc_name: null };

describe('sale-line category snapshot (owner decision 1)', () => {
  it('records main + sub ids and names as they are at posting time', () => {
    expect(
      snapshotFromRow({ ...base, category_id: 'grocery', c_name: 'Grocery', subcategory_id: 'tea', sc_name: 'Tea & coffee' })
    ).toEqual({ categoryId: 'grocery', categoryName: 'Grocery', subcategoryId: 'tea', subcategoryName: 'Tea & coffee' });
  });
  it('normalises a legacy product whose category_id points at a sub', () => {
    expect(
      snapshotFromRow({ ...base, category_id: 'tea', c_name: 'Tea & coffee', c_parent_id: 'grocery', pc_name: 'Grocery' })
    ).toEqual({ categoryId: 'grocery', categoryName: 'Grocery', subcategoryId: 'tea', subcategoryName: 'Tea & coffee' });
  });
  it('uncategorised product → null category', () => {
    expect(snapshotFromRow({ ...base })).toEqual({ categoryId: null, categoryName: null, subcategoryId: null, subcategoryName: null });
    expect(snapshotFromRow(undefined).categoryId).toBeNull();
  });
  it('report label prefers the snapshot name and folds "Show on · Reports = off" into Other categories', () => {
    expect(REPORT_CATEGORY_LABEL_SQL).toMatch(/si\.category_snapshot_source IS NOT NULL/);
    expect(REPORT_CATEGORY_LABEL_SQL).toMatch(/COALESCE\(si\.category_name_at_sale, cs\.name/);
    expect(REPORT_CATEGORY_LABEL_SQL).toMatch(/show_on_reports = FALSE THEN 'Other categories'/);
  });
});
