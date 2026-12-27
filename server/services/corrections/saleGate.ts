/**
 * WP-17b gate for sale and sales-return corrections (plan WP-17b-PLAN.md §2, §R.2, §R.5). The server alone
 * decides, on every call, before any lock is taken:
 *   - Edit of a sale or return is unavailable in every edition until WP-08 brings the sale editor (Q2).
 *   - Network and Cloud: unavailable until WP-04/05/08 establish verified device identity, per-device
 *     sessions and server-controlled shifts, and the switch matrix passes (Q7). Nothing in a request can
 *     turn it on; there is no setting.
 *   - Simple: available only when the server's own edition is simple, the request arrived on the loopback
 *     socket (the socket's own address; forwarded headers and req.ip are ignored), and the caller is an
 *     authenticated, active user of the shop that owns the document (Q5).
 */
import { readEdition } from '../../config/edition.js';
import { getDatabaseService } from '../databaseService.js';
import { CorrectionAction, CorrectionBlocked, CorrectionInputError } from './types.js';
import { ymd } from './adapters/common.js';

export const SALE_KINDS = new Set(['sale', 'sales_return']);

/** What the route knows about the request (never taken from the body). */
export interface RequestOrigin {
  /** `req.socket.remoteAddress`: the TCP peer, not a header. */
  remoteAddress?: string | null;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopback(addr: string | null | undefined): boolean {
  return !!addr && LOOPBACK.has(addr);
}

export const COUNTER_IDENTITY_TEXT =
  'Sale and return corrections are made at a paired counter with an open shift. They become available when counter pairing arrives.';
export const SIMPLE_LOCAL_TEXT = 'Sale and return corrections are made on the shop computer itself.';
export const EDIT_NOT_AVAILABLE_TEXT =
  'Editing a sale arrives with the POS sale editor. Reverse the sale and sell again, or use a partial return.';

/** Refuses Edit of a sale or return everywhere (Q2): a 409, not a blocked preview, so no API caller can use it. */
export function assertSaleActionAvailable(entity: string, action: CorrectionAction | string): void {
  if (SALE_KINDS.has(entity) && action !== 'reverse') {
    throw new CorrectionInputError(EDIT_NOT_AVAILABLE_TEXT, 'EDIT_NOT_AVAILABLE', 409);
  }
}

/**
 * The edition, socket and shop-scope checks. Throws CorrectionBlocked (a blocking item the dialog shows; nothing
 * is written) when the correction cannot be made from here.
 */
export async function assertSaleGate(
  tenantId: string,
  entity: string,
  action: CorrectionAction | string,
  userId: string,
  origin: RequestOrigin | null | undefined
): Promise<void> {
  if (!SALE_KINDS.has(entity)) return;
  assertSaleActionAvailable(entity, action);
  const edition = readEdition(process.env);
  if (edition !== 'simple') {
    throw new CorrectionBlocked({ code: 'COUNTER_IDENTITY_REQUIRED', text: COUNTER_IDENTITY_TEXT });
  }
  if (!isLoopback(origin?.remoteAddress)) {
    throw new CorrectionBlocked({ code: 'COUNTER_IDENTITY_REQUIRED', text: SIMPLE_LOCAL_TEXT });
  }
  const u = await getDatabaseService().query(
    `SELECT 1 FROM users WHERE tenant_id = $1 AND id = $2 AND COALESCE(is_active, TRUE) = TRUE LIMIT 1`,
    [tenantId, userId]
  );
  if (!u.length) throw new CorrectionInputError('Sign in to this shop to make corrections.', 'FORBIDDEN', 403);
}

/** Title data for a refused preview, read without locks (the dialog header still shows what was opened). */
export async function saleTitle(tenantId: string, entity: string, id: string) {
  const db = getDatabaseService();
  if (entity === 'sale') {
    const r = (await db.query(`SELECT sale_number, created_at, grand_total FROM shop_sales WHERE tenant_id = $1 AND id = $2`, [tenantId, id]))[0];
    return r ? { kindLabel: 'Sale', ref: r.sale_number, date: ymd(r.created_at), amount: Number(r.grand_total), status: 'posted' } : null;
  }
  const r = (await db.query(`SELECT return_number, return_date, total_return_amount FROM shop_sales_returns WHERE tenant_id = $1 AND id = $2`, [tenantId, id]))[0];
  return r ? { kindLabel: 'Sales return', ref: r.return_number, date: ymd(r.return_date), amount: Number(r.total_return_amount), status: 'posted' } : null;
}
