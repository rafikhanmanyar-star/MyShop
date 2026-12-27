/**
 * Owner decision WP-08-Q6 (2026-09-29): sales tax, off unless the shop configured its registration and item rates.
 * The rule itself is shared/salesTax.ts (the POS uses the identical copy). The server is the authority: a sale is
 * checked line by line against each product's rate and the shop's mode before anything is posted.
 */
import { effectiveRate, round2, taxLine, type SalesTaxPolicy } from '../shared/salesTax.js';

export interface ShopTaxSettings extends SalesTaxPolicy {
  registrationNo: string | null;
  defaultRate: number;
  needsReview: boolean;
}

export class SalesTaxRefused extends Error {
  statusCode = 400;
  constructor(public code: 'TAX_MISMATCH' | 'TAX_NOT_REGISTERED', message: string, public detail?: unknown) {
    super(message);
  }
}

export async function getTaxSettings(q: { query: (sql: string, p?: unknown[]) => Promise<any[]> }, tenantId: string): Promise<ShopTaxSettings> {
  const r = (await q.query(
    `SELECT sales_tax_registered, tax_inclusive, sales_tax_registration_no, default_tax_rate, sales_tax_needs_review
       FROM shop_policies WHERE tenant_id = $1`,
    [tenantId]
  ))[0];
  const on = (v: unknown) => v === true || v === 1 || v === '1' || v === 't';
  return {
    registered: on(r?.sales_tax_registered),
    inclusive: on(r?.tax_inclusive),
    registrationNo: r?.sales_tax_registration_no ?? null,
    defaultRate: Number(r?.default_tax_rate) || 0,
    needsReview: on(r?.sales_tax_needs_review),
  };
}

type SaleLine = { productId: string; quantity: number; unitPrice: number; discountAmount?: number; taxAmount?: number; subtotal?: number };

/**
 * Checks a sale's tax against the shop's rule (TAX_MISMATCH / TAX_NOT_REGISTERED, 400). Tolerance: 1 paisa per line.
 * Returns the checked totals (net, tax, gross).
 */
export async function checkSaleTax(
  q: { query: (sql: string, p?: unknown[]) => Promise<any[]> },
  tenantId: string,
  sale: { items: SaleLine[]; taxTotal?: number; grandTotal?: number; discountTotal?: number }
): Promise<{ net: number; tax: number; gross: number }> {
  const policy = await getTaxSettings(q, tenantId);
  const items = sale.items ?? [];
  const sentTax = round2(Number(sale.taxTotal) || 0);
  if (!policy.registered) {
    const lineTax = round2(items.reduce((a, l) => a + (Number(l.taxAmount) || 0), 0));
    if (sentTax > 0.005 || lineTax > 0.005) {
      throw new SalesTaxRefused('TAX_NOT_REGISTERED', 'This shop is not registered for sales tax, so no tax can be charged. Set up the registration in Settings › Accounting first, or ring the sale up without tax.');
    }
    const gross = round2(items.reduce((a, l) => a + Math.max(0, Number(l.unitPrice) * Number(l.quantity) - (Number(l.discountAmount) || 0)), 0));
    return { net: gross, tax: 0, gross };
  }
  const ids = [...new Set(items.map((l) => String(l.productId)))];
  const rates = new Map<string, number>(
    (await q.query(`SELECT id, tax_rate FROM shop_products WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, ids])).map((r: any) => [String(r.id), Number(r.tax_rate) || 0])
  );
  let net = 0;
  let tax = 0;
  let gross = 0;
  const wrong: { productId: string; sent: number; expected: number }[] = [];
  for (const l of items) {
    const exp = taxLine(policy, { unitPrice: Number(l.unitPrice), quantity: Number(l.quantity), discountAmount: Number(l.discountAmount) || 0, rate: effectiveRate(policy, rates.get(String(l.productId)) ?? 0) });
    if (Math.abs((Number(l.taxAmount) || 0) - exp.tax) > 0.011) wrong.push({ productId: String(l.productId), sent: Number(l.taxAmount) || 0, expected: exp.tax });
    net += exp.net;
    tax += exp.tax;
    gross += exp.gross;
  }
  net = round2(net);
  tax = round2(tax);
  gross = round2(gross);
  const tol = 0.011 * Math.max(1, items.length);
  if (wrong.length || Math.abs(sentTax - tax) > tol) {
    throw new SalesTaxRefused(
      'TAX_MISMATCH',
      `The sale's tax (${sentTax.toFixed(2)}) does not match the shop's tax rule (${tax.toFixed(2)} ${policy.inclusive ? 'included in the prices' : 'on top of the prices'}). Reload the POS and ring it up again.`,
      { expectedTax: tax, lines: wrong }
    );
  }
  return { net, tax, gross };
}
