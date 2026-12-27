/**
 * UAT25 MD-09: may a quantity of this product be returned in fractions? Only weighed or measured units (kg, g, L, ml,
 * metres...) are divisible, matching the existing request-unit rule (kg/g/L/ml decimal, pack/piece whole). A line
 * that was itself sold in a fraction stays returnable in fractions, so legitimate decimal sales are never blocked.
 * Shared by the return screen and the server.
 */
const DIVISIBLE = new Set([
  'kg', 'kgs', 'kilogram', 'kilograms', 'g', 'gm', 'gms', 'gram', 'grams',
  'l', 'lt', 'ltr', 'ltrs', 'litre', 'litres', 'liter', 'liters', 'ml',
  'm', 'mtr', 'meter', 'meters', 'metre', 'metres', 'cm', 'ft', 'feet', 'yard', 'yards',
]);

export function isDivisibleUnit(unit: unknown): boolean {
  return DIVISIBLE.has(String(unit ?? '').trim().toLowerCase().replace(/\.$/, ''));
}

const fractional = (n: number) => Math.abs(n - Math.round(n)) > 1e-9;

/** A message when this return quantity is not allowed for the line, else null. */
export function returnQuantityProblem(qty: number, line: { unit?: unknown; soldQty: number; productName?: string | null }): string | null {
  const name = line.productName || 'this product';
  if (!Number.isFinite(qty) || qty < 0) return `The return quantity for "${name}" cannot be negative.`;
  if (qty > 0 && fractional(qty) && !isDivisibleUnit(line.unit) && !fractional(Number(line.soldQty) || 0)) {
    return `"${name}" is sold in whole units (${String(line.unit || 'pcs')}). Return a whole number.`;
  }
  return null;
}
