/**
 * Sales tax rule (owner decision WP-08-Q6, 2026-09-29). Identical copy in client/src/shared/salesTax.ts (a test checks).
 *
 * Tax is charged only when the shop is registered for sales tax AND the item has a rate. Per line, after its own
 * discount:
 *  - prices exclude tax: net = price × qty − discount; tax = net × rate; the customer pays net + tax;
 *  - prices include tax: gross = price × qty − discount; tax = gross × rate ÷ (1 + rate); net = gross − tax.
 * Every amount is rounded to 2 decimals per line; the sale's tax is the sum of its lines' tax, so the customer's
 * payment = net sales + tax exactly. A return gives back each returned line's own tax, pro rata by quantity, and the
 * last units returned give back exactly what is left of the line's tax (no rounding drift).
 */

export interface SalesTaxPolicy {
  /** The shop is registered for sales tax (off by default; nothing is charged while off). */
  registered: boolean;
  /** Shelf prices already include tax. */
  inclusive: boolean;
}

export interface TaxLineIn {
  unitPrice: number;
  quantity: number;
  discountAmount?: number;
  /** The item's rate in percent (e.g. 17). */
  rate: number;
}

export interface TaxLineOut {
  /** Before tax, after discount. */
  net: number;
  tax: number;
  /** What the customer pays for the line. */
  gross: number;
  /** The rate applied (0 when no tax is charged). */
  rate: number;
}

export const round2 = (v: number): number => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

export const NO_TAX: SalesTaxPolicy = { registered: false, inclusive: false };

/** The rate that applies to an item in this shop (0 unless registered and the item has a positive rate). */
export function effectiveRate(policy: SalesTaxPolicy, itemRate: unknown): number {
  const r = Number(itemRate);
  return policy.registered && Number.isFinite(r) && r > 0 ? r : 0;
}

export function taxLine(policy: SalesTaxPolicy, line: TaxLineIn): TaxLineOut {
  const base = round2(Math.max(0, Number(line.unitPrice) * Number(line.quantity) - (Number(line.discountAmount) || 0)));
  const rate = effectiveRate(policy, line.rate);
  if (!rate) return { net: base, tax: 0, gross: base, rate: 0 };
  if (policy.inclusive) {
    const tax = round2((base * rate) / (100 + rate));
    return { net: round2(base - tax), tax, gross: base, rate };
  }
  const tax = round2((base * rate) / 100);
  return { net: base, tax, gross: round2(base + tax), rate };
}

export function taxTotals(policy: SalesTaxPolicy, lines: TaxLineIn[]): { lines: TaxLineOut[]; net: number; tax: number; gross: number } {
  const out = lines.map((l) => taxLine(policy, l));
  return {
    lines: out,
    net: round2(out.reduce((a, l) => a + l.net, 0)),
    tax: round2(out.reduce((a, l) => a + l.tax, 0)),
    gross: round2(out.reduce((a, l) => a + l.gross, 0)),
  };
}

/**
 * The tax given back when `qty` units of a sold line are returned: pro rata by quantity; when these are the last units
 * of the line, exactly what is left of its tax (so a line returned in parts gives back its whole tax, never more).
 */
export function returnedTax(line: { quantity: number; taxAmount: number }, alreadyReturnedQty: number, alreadyReturnedTax: number, qty: number): number {
  const sold = Number(line.quantity) || 0;
  const tax = Number(line.taxAmount) || 0;
  if (!(sold > 0) || !(tax > 0) || !(qty > 0)) return 0;
  const left = sold - (Number(alreadyReturnedQty) || 0);
  if (qty >= left - 1e-9) return round2(tax - (Number(alreadyReturnedTax) || 0));
  return round2((tax * qty) / sold);
}
