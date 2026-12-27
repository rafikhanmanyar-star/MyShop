/**
 * Owner decision WP-08-Q6: the customer mobile app (unchanged) adds each item's `tax_rate` on top of its price when it
 * shows the cart. So the mobile API sends the rate that really goes on top for this shop: the item's rate when the
 * shop is registered and its prices exclude tax, otherwise 0 (unregistered: no tax; prices including tax: the shelf
 * price is what the customer pays). The order the server records follows the same rule (mobileOrderService).
 */
import type express from 'express';
import { effectiveRate } from '../../shared/salesTax.js';
import { getTaxSettings } from '../../services/salesTaxService.js';

type Db = { query: (sql: string, p?: unknown[]) => Promise<any[]> };

function hasTaxField(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object' || depth > 6) return false;
  if (Array.isArray(v)) return v.some((x) => hasTaxField(x, depth + 1));
  const o = v as Record<string, unknown>;
  if ('tax_rate' in o || 'taxPerBundle' in o) return true;
  return Object.values(o).some((x) => hasTaxField(x, depth + 1));
}

export function onTopView(body: unknown, onTop: boolean, depth = 0): unknown {
  if (!body || typeof body !== 'object' || depth > 8) return body;
  if (Array.isArray(body)) return body.map((x) => onTopView(x, onTop, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (k === 'tax_rate') out[k] = onTop ? effectiveRate({ registered: true, inclusive: false }, v) : 0;
    else if (k === 'taxPerBundle') out[k] = onTop ? v : 0;
    else out[k] = onTopView(v, onTop, depth + 1);
  }
  return out;
}

export function mobileTaxView(db: Db): express.RequestHandler {
  return (req: any, res, next) => {
    const send = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (!req.tenantId || !hasTaxField(body)) return send(body);
      getTaxSettings(db, req.tenantId)
        .then((p) => send(onTopView(body, p.registered && !p.inclusive)))
        .catch(() => send(body));
      return res;
    }) as any;
    next();
  };
}
