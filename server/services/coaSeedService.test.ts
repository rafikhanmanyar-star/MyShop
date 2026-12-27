import { describe, expect, it, vi } from 'vitest';

vi.mock('./databaseService.js', () => ({ getDatabaseService: () => ({}) }));

const { DEFAULT_COA_TEMPLATE, planCoaSeed } = await import('./coaSeedService.js');

describe('DEFAULT_COA_TEMPLATE', () => {
  it('has unique names (case-insensitive) — idx_accounts_tenant_name_unique would reject the seed otherwise', () => {
    const names = DEFAULT_COA_TEMPLATE.map((r) => r.name.trim().toLowerCase());
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  it('has unique codes and every parent exists earlier in the template', () => {
    const seen = new Set<string>();
    for (const row of DEFAULT_COA_TEMPLATE) {
      expect(seen.has(row.code), row.code).toBe(false);
      if (row.parent_code) expect(seen.has(row.parent_code), `${row.code} → ${row.parent_code}`).toBe(true);
      seen.add(row.code);
    }
  });

  it('keeps the canonical leaf names services look up', () => {
    const byCode = new Map(DEFAULT_COA_TEMPLATE.map((r) => [r.code, r.name]));
    expect(byCode.get('11101')).toBe('Cash on Hand');
    const leafNames = DEFAULT_COA_TEMPLATE.filter((r) => r.level === 4).map((r) => r.name);
    for (const n of ['Cost of Goods Sold', 'Other Income', 'Other Expenses']) expect(leafNames).toContain(n);
  });
});

describe('planCoaSeed', () => {
  it('inserts the whole template for an empty tenant', () => {
    expect(planCoaSeed([]).toInsert).toHaveLength(DEFAULT_COA_TEMPLATE.length);
  });

  it('skips existing codes and name clashes, and resolves parents to existing ids', () => {
    const plan = planCoaSeed([
      { id: 'acc-cash', code: '11101', name: 'Cash on Hand' }, // created on demand at registration
      { id: 'acc-grp', code: '11100', name: 'Cash & Cash Equivalents' },
      { id: 'acc-x', code: '99999', name: 'rent expense' }, // same name, different code
    ]);
    const codes = plan.toInsert.map((r) => r.code);
    expect(codes).not.toContain('11101');
    expect(codes).not.toContain('11100');
    expect(plan.nameClashes.some((c) => c.includes('Rent Expense'))).toBe(true);
    expect(plan.existingIdByCode.get('11100')).toBe('acc-grp');
    expect(plan.toInsert.length).toBe(DEFAULT_COA_TEMPLATE.length - 3);
  });
});
