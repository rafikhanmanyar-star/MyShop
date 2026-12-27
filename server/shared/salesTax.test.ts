import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { effectiveRate, NO_TAX, returnedTax, round2, taxLine, taxTotals } from './salesTax.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REG_EXCL = { registered: true, inclusive: false };
const REG_INCL = { registered: true, inclusive: true };

describe('sales tax rule (WP-08-Q6)', () => {
  it('client and server copies are identical', () => {
    const server = fs.readFileSync(path.join(here, 'salesTax.ts'), 'utf8');
    const client = fs.readFileSync(path.join(here, '..', '..', 'client', 'src', 'shared', 'salesTax.ts'), 'utf8');
    expect(client).toBe(server);
  });

  it('an unregistered shop charges no tax, whatever the item rate', () => {
    expect(taxLine(NO_TAX, { unitPrice: 100, quantity: 2, rate: 17 })).toEqual({ net: 200, tax: 0, gross: 200, rate: 0 });
    expect(effectiveRate({ registered: false, inclusive: true }, 17)).toBe(0);
    expect(effectiveRate(REG_EXCL, 0)).toBe(0);
    expect(effectiveRate(REG_EXCL, 'x')).toBe(0);
  });

  it('prices exclude tax: net × rate on top, after the line discount', () => {
    expect(taxLine(REG_EXCL, { unitPrice: 100, quantity: 3, discountAmount: 30, rate: 17 })).toEqual({ net: 270, tax: 45.9, gross: 315.9, rate: 17 });
  });

  it('prices include tax: tax taken out of the gross; net + tax = gross exactly', () => {
    const l = taxLine(REG_INCL, { unitPrice: 117, quantity: 1, rate: 17 });
    expect(l).toEqual({ net: 100, tax: 17, gross: 117, rate: 17 });
    const odd = taxLine(REG_INCL, { unitPrice: 99.99, quantity: 3, discountAmount: 0.97, rate: 16 });
    expect(round2(odd.net + odd.tax)).toBe(odd.gross);
  });

  it('mixed rates: the sale tax is the sum of the lines; payment = net + tax', () => {
    const t = taxTotals(REG_EXCL, [
      { unitPrice: 350, quantity: 2, rate: 17 },
      { unitPrice: 180, quantity: 1, rate: 0 },
      { unitPrice: 60, quantity: 5, discountAmount: 15, rate: 5 },
    ]);
    expect(t.lines.map((l) => l.tax)).toEqual([119, 0, 14.25]);
    expect(t.tax).toBe(133.25);
    expect(t.gross).toBe(round2(t.net + t.tax));
  });

  it('returns: pro rata by quantity; the last units give back exactly what is left (no drift)', () => {
    const line = { quantity: 3, taxAmount: 10 }; // 3.333… per unit
    const a = returnedTax(line, 0, 0, 1);
    const b = returnedTax(line, 1, a, 1);
    const c = returnedTax(line, 2, round2(a + b), 1);
    expect([a, b, c]).toEqual([3.33, 3.33, 3.34]);
    expect(round2(a + b + c)).toBe(10);
    expect(returnedTax(line, 0, 0, 3)).toBe(10);
    expect(returnedTax({ quantity: 2, taxAmount: 0 }, 0, 0, 1)).toBe(0);
  });
});
