import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { allowlistRows, EXCLUDED_FROM_AUTOMATIC_APPROVAL, STANDARD_OPERATING_EXPENSE_CODES } from './standardPosting.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('UAT25 standard expense allowlist (MD-03)', () => {
  it('is the 12 operating heads, all standard level-4 expense leaves under 61000-63000', () => {
    const rows = allowlistRows();
    expect(rows).toHaveLength(12);
    expect(rows.every(r => ['61000', '62000', '63000'].includes(r.parent))).toBe(true);
  });

  it('never includes cost of sales, discounts, freight or finance charges', () => {
    for (const code of EXCLUDED_FROM_AUTOMATIC_APPROVAL) expect(STANDARD_OPERATING_EXPENSE_CODES).not.toContain(code);
    expect(STANDARD_OPERATING_EXPENSE_CODES.some(c => c.startsWith('5') || c.startsWith('8'))).toBe(false);
  });

  it('migration 117 carries exactly the same code, name and parent triples', () => {
    const sql = fs.readFileSync(path.join(here, '../migrations/117-standard-posting-defaults.sql'), 'utf8');
    const triples = [...sql.matchAll(/\('(\d{5})','([^']+)','(\d{5})'\)/g)].map(m => ({ code: m[1], name: m[2], parent: m[3] }));
    expect(triples).toEqual(allowlistRows());
  });
});
