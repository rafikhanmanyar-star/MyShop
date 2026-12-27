/**
 * Exact decimal arithmetic for the migration package: quantities, costs and values are scaled integers (BigInt, 6 decimals),
 * never JavaScript floating point. A value read from the package or from a PostgreSQL numeric (always a string) is parsed once;
 * sums and products are exact. A product of two scaled values has 12 decimals ("wide") and is only rounded when a journal
 * amount (2 decimals) is made, and then exactly once.
 */
export const SCALE = 6;
const UNIT = 10n ** BigInt(SCALE);

/** value × 10^6 */
export type Dec = bigint;
/** value × 10^12 (a product of two Dec) */
export type Wide = bigint;

const RE = /^-?\d+(\.\d+)?$/;

/** Parse a decimal string (or an integer-valued number) exactly. null = not a plain decimal number or more than 6 decimals. */
export function parseDec(v: unknown, maxDecimals = SCALE): Dec | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    if (!Number.isInteger(v)) return null; // fractional JS numbers are never trusted: they must arrive as strings
    v = String(v);
  }
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!RE.test(s)) return null;
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const frac = f.replace(/0+$/, '');
  if (frac.length > Math.min(maxDecimals, SCALE)) return null;
  const big = BigInt(i) * UNIT + BigInt(frac.padEnd(SCALE, '0') || '0');
  return neg ? -big : big;
}

/** Number of decimals that matter (trailing zeros ignored); 0 for an integer. */
export function decimalsOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) ? 0 : null;
  if (typeof v !== 'string' || !RE.test(v.trim())) return null;
  const f = (v.trim().split('.')[1] ?? '').replace(/0+$/, '');
  return f.length;
}

function fmtScaled(x: bigint, scale: number, places: number): string {
  const neg = x < 0n;
  const abs = neg ? -x : x;
  const div = 10n ** BigInt(scale);
  const whole = abs / div;
  let frac = (abs % div).toString().padStart(scale, '0');
  if (places < scale) frac = frac.slice(0, places); // callers only ask for fewer places when the rest is zero
  else frac = frac.padEnd(places, '0');
  const body = places > 0 ? `${whole}.${frac}` : `${whole}`;
  return neg && (whole !== 0n || /[1-9]/.test(frac)) ? `-${body}` : body;
}

/** Fixed places, e.g. fmt(12500000n, 2) = "12.50". The value must have no digits beyond `places`. */
export function fmt(d: Dec, places = 2): string {
  return fmtScaled(d, SCALE, places);
}

export function fmtWide(w: Wide, places = 4): string {
  return fmtScaled(w, SCALE * 2, places);
}

export const mul = (a: Dec, b: Dec): Wide => a * b;

/** Round a wide value (12 decimals) to 2 decimals, half away from zero: the one rounding a journal amount gets. */
export function roundWideTo2(w: Wide): Dec {
  const step = 10n ** BigInt(SCALE * 2 - 2); // 10^10
  const neg = w < 0n;
  const abs = neg ? -w : w;
  let q = abs / step;
  if (abs % step >= step / 2n) q += 1n;
  const cents = neg ? -q : q;
  return cents * 10n ** BigInt(SCALE - 2);
}

export const sumDec = (xs: Dec[]): Dec => xs.reduce((a, b) => a + b, 0n);
export const sumWide = (xs: Wide[]): Wide => xs.reduce((a, b) => a + b, 0n);

/** Exact equality of two decimal strings / numbers as numbers (so "10", "10.00" and "10.0000" are equal). */
export function sameDec(a: unknown, b: unknown): boolean {
  const x = parseDec(a);
  const y = parseDec(b);
  return x !== null && y !== null && x === y;
}

/** A canonical string for a value that came from PostgreSQL (numeric text), e.g. "12.5000" -> "12.5". */
export function canon(v: unknown): string {
  const d = parseDec(v);
  if (d === null) return String(v);
  return fmtScaled(d, SCALE, SCALE).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}
