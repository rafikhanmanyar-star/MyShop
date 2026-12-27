/** Purchase bill form helpers (moved unchanged from the purchase bills section). */
import { shopApi } from '../../../services/shopApi';
import type { LineItem } from './PurchaseItemRow';

export function newLineId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `ln-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Money from API/UI (string, number, snake or camel); commas stripped; NaN → 0. */
export function parseMoney(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Prefer a finite value from `primary` (e.g. inventory row); otherwise parseMoney(fallback).
 * Avoids losing catalog prices when stock payload has NaN or missing fields.
 */
export function coalesceMoney(primary: unknown, fallback: unknown): number {
  if (primary !== null && primary !== undefined && primary !== '') {
    const n = typeof primary === 'number' ? primary : parseFloat(String(primary).replace(/,/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return parseMoney(fallback);
}

/** Default expiry for new lines: same calendar day, one year ahead (YYYY-MM-DD). */
export function defaultExpiryDate(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Normalize expiry from API (string, ISO datetime, or Date) without defaulting to today — used when loading existing bill lines */
export function isoDateFromPurchaseApi(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') {
    const t = value.trim();
    const ymd = t.match(/^(\d{4}-\d{2}-\d{2})/);
    if (ymd) return ymd[1];
    return '';
  }
  if (value instanceof Date && !Number.isNaN(value.valueOf())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return '';
}

/** Push line cost/retail to shop_products (last line wins if the same SKU appears twice). */
export async function flushSkuPricesToProducts(items: LineItem[]): Promise<void> {
  const seen = new Map<string, { unitCost: number; retailPrice: number }>();
  for (const i of items) {
    seen.set(i.productId, { unitCost: i.unitCost, retailPrice: i.retailPrice });
  }
  for (const [productId, prices] of seen) {
    await shopApi.updateProduct(productId, {
      cost_price: prices.unitCost,
      retail_price: prices.retailPrice,
    });
  }
}

export function normalizeList<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && 'data' in raw && Array.isArray((raw as { data: T[] }).data)) return (raw as { data: T[] }).data;
  return [];
}

/** Only posted bills with an outstanding balance can be paid from supplier payments. */
export function purchaseBillCanPay(b: { is_posted?: unknown; balance_due?: unknown }): boolean {
  const posted = b.is_posted !== false && b.is_posted !== 0;
  if (!posted) return false;
  return (Number(b.balance_due) || 0) > 0;
}

/** Drafts stay editable; posted bills are editable only until any payment (or zero balance). */
export function purchaseBillCanEdit(b: {
  is_posted?: unknown;
  paid_amount?: unknown;
  status?: unknown;
  balance_due?: unknown;
  total_amount?: unknown;
}): boolean {
  if (b.is_posted === false || b.is_posted === 0) return true;
  const paid = Number(b.paid_amount) || 0;
  if (paid > 0) return false;
  const st = String(b.status ?? '').trim();
  if (st === 'Paid' || st === 'Partial') return false;
  const bal = Number(b.balance_due);
  const tot = Number(b.total_amount);
  if (!Number.isNaN(tot) && tot > 0 && !Number.isNaN(bal) && bal <= 0) return false;
  return true;
}

/** fetch-based apiClient surfaces `{ error }`; legacy axios used `response.data.error`. */
export function procurementHttpErr(err: unknown, fallback: string): string {
  const e = err as { error?: string; message?: string; response?: { data?: { error?: string } } };
  return e?.error || e?.response?.data?.error || e?.message || fallback;
}
