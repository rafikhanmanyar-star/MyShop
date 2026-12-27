/**
 * WP-08: counter controls checked before a POS sale is posted (the route calls them; createSale's accounting, stock and
 * journal logic is unchanged). A retry of a sale number the server already has skips them, so a sale whose answer was
 * lost is still answered from the existing record.
 *
 *  - Simple (owner decision Q1): no sale without an open day (or a pre-WP-21 shift of the seller).
 *  - Network / Cloud (Q3): a counter that requires a shift needs the seller's open shift on that counter.
 *    `shop_terminals.requires_shift` NULL = edition default (Network: required; Cloud: not required).
 *  - Approvals (Q4): when Settings › Approvals has "price override" or "discounts above N %" on, a cashier's sale with
 *    such a line carries a one-use approval granted by the owner or accountant (password or PIN), bound to the exact
 *    lines. The owner selling needs none. Every grant is audited.
 *  - Quick PIN (Q2): 4–6 digits, bcrypt, each user sets their own, the owner resets anyone's; 5 wrong PINs lock PIN
 *    sign-in for that user until they sign in with their password. Off until the owner turns it on.
 */
import { createHash, randomBytes } from 'node:crypto';
import { normaliseApprovals } from '../../shared/settingsAccess.js';
import bcrypt from 'bcryptjs';
import { getDatabaseService } from '../databaseService.js';
import { readEdition } from '../../config/edition.js';
import { CashDrawerRefused } from '../cashDrawer.js';
import { writeAudit } from '../corrections/audit.js';
import { heldSaleReviewOn, isOfflineReplay } from '../heldSalesService.js';

type Q = { query: (sql: string, params?: any[]) => Promise<any[]> };
const round2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface SaleLineIn { productId: string; quantity: number; unitPrice: number; discountAmount?: number }

/** The lines an approval covers: product, quantity, unit price, discount (order-independent). */
export function cartHash(items: SaleLineIn[]): string {
  const rows = (items ?? []).map((i) => [String(i.productId), round2(i.quantity), round2(i.unitPrice), round2(i.discountAmount ?? 0)]);
  rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return sha(JSON.stringify(rows));
}

export function requiresShiftFor(terminalSetting: boolean | null | undefined, edition = readEdition()): boolean {
  if (terminalSetting === true || terminalSetting === false) return terminalSetting;
  return edition === 'network';
}

export interface ApprovalReason { kind: 'priceOverride' | 'discount'; productId?: string; name?: string; listPrice?: number; price?: number; pct?: number; limit?: number }

/** Which lines of this cart need an approval under the shop's switches (empty when none or the switches are off). */
export async function approvalReasons(q: Q, tenantId: string, items: SaleLineIn[], saleDiscountTotal = 0): Promise<ApprovalReason[]> {
  const s = (await q.query(`SELECT approvals FROM shop_settings WHERE tenant_id = $1`, [tenantId]))[0];
  // Same reading as Settings: a shop with no stored switches has the defaults (all off, WP-08-Q4).
  const a = normaliseApprovals(s ? (typeof s.approvals === 'string' ? JSON.parse(s.approvals) : s.approvals) : undefined);
  const priceOn = a.priceOverride;
  const limit = a.discountsAbovePct;
  if (!priceOn && limit == null) return [];
  const ids = [...new Set((items ?? []).map((i) => String(i.productId)))];
  const rows = ids.length ? await q.query(`SELECT id, name, retail_price FROM shop_products WHERE tenant_id = $1 AND id = ANY($2)`, [tenantId, ids]) : [];
  const byId = new Map(rows.map((r: any) => [r.id, r]));
  const out: ApprovalReason[] = [];
  let gross = 0;
  let disc = 0;
  for (const i of items ?? []) {
    const p = byId.get(String(i.productId));
    const list = round2(p?.retail_price);
    const price = round2(i.unitPrice);
    gross += price * (Number(i.quantity) || 0);
    disc += round2(i.discountAmount ?? 0);
    if (priceOn && p && Math.abs(price - list) >= 0.005) out.push({ kind: 'priceOverride', productId: p.id, name: p.name, listPrice: list, price });
    if (limit != null && price * (Number(i.quantity) || 0) > 0) {
      const pct = (round2(i.discountAmount ?? 0) / (price * (Number(i.quantity) || 0))) * 100;
      if (pct > limit + 1e-9) out.push({ kind: 'discount', productId: p?.id, name: p?.name, pct: Math.round(pct * 100) / 100, limit });
    }
  }
  // A cart-level discount on top of the line discounts.
  const extra = round2(saleDiscountTotal) - round2(disc);
  if (limit != null && gross > 0 && extra > 0.005) {
    const pct = (extra / gross) * 100;
    if (pct > limit + 1e-9) out.push({ kind: 'discount', pct: Math.round(pct * 100) / 100, limit });
  }
  return out;
}

/** Checks before a POS sale is posted. Throws CashDrawerRefused (code, message, status) when the sale may not go ahead. */
export async function checkPosSale(
  tenantId: string,
  sale: { saleNumber?: string; items?: SaleLineIn[]; discountTotal?: number; terminalId?: string | null; shiftId?: string | null; approvalToken?: string | null },
  seller: { userId: string | null; role: string | null; deviceTerminalId?: string | null }
) {
  const db = getDatabaseService();
  if (sale.saleNumber) {
    const dup = await db.query(`SELECT id FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2 LIMIT 1`, [tenantId, sale.saleNumber]);
    if (dup.length) return; // a retry: createSale answers from the existing record
  }
  const edition = readEdition();
  if (edition === 'simple') {
    // Day mode: with no drawer open at all (no day, no shift from before WP-21), nothing is sold. A sale that names a
    // shift, a shop still on pre-WP-21 shifts, and a queued offline replay (held-sale review) keep createSale's own
    // drawer rules and refusals unchanged.
    const named = !!sale.shiftId;
    const replay = heldSaleReviewOn() && isOfflineReplay(sale.saleNumber);
    if (!named && !replay) {
      const open = await db.query(`SELECT 1 FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open' AND NOT restored_historical LIMIT 1`, [tenantId]);
      if (!open.length) throw new CashDrawerRefused('SALE_NEEDS_DAY', 'The day is not open, so nothing can be sold yet. Open the day on Day Summary (the owner or a cashier allowed to).', 409);
    }
  } else {
    const terminalId = seller.deviceTerminalId || sale.terminalId || null;
    if (terminalId) {
      const t = (await db.query(`SELECT id, name, requires_shift FROM shop_terminals WHERE tenant_id = $1 AND id = $2`, [tenantId, terminalId]))[0];
      if (t && requiresShiftFor(t.requires_shift, edition)) {
        const sh = await db.query(
          `SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND terminal_id = $2 AND cashier_id = $3 AND status = 'open' LIMIT 1`,
          [tenantId, terminalId, seller.userId]
        );
        if (!sh.length) throw new CashDrawerRefused('SHIFT_REQUIRED', `${t.name || 'This counter'} needs an open shift before selling. Open your shift first.`, 409);
      }
    }
  }
  if (seller.role === 'admin') return;
  const reasons = await approvalReasons(db, tenantId, sale.items ?? [], sale.discountTotal ?? 0);
  if (!reasons.length) return;
  const token = String(sale.approvalToken ?? '').trim();
  if (!token) throw Object.assign(new CashDrawerRefused('APPROVAL_REQUIRED', 'This sale needs the owner\'s or accountant\'s approval (price change or discount above the limit).', 403), { reasons });
  const hash = cartHash(sale.items ?? []);
  const used = await db.query(
    `UPDATE pos_approvals SET used_at = NOW(), used_by_sale_id = $4
     WHERE tenant_id = $1 AND token_hash = $2 AND cart_hash = $3 AND expires_at > NOW() AND (used_at IS NULL OR used_by_sale_id = $4)
       AND requested_by=$5
       AND EXISTS (SELECT 1 FROM users approver WHERE approver.id=pos_approvals.approver_id
        AND approver.tenant_id=pos_approvals.tenant_id AND approver.is_active AND approver.role IN ('admin','accountant'))
     RETURNING id`,
    [tenantId, sha(token), hash, sale.saleNumber ?? null, seller.userId]
  );
  if (!used.length) throw Object.assign(new CashDrawerRefused('APPROVAL_INVALID', 'The approval does not match this sale, was already used, or has expired. Ask for approval again.', 403), { reasons });
}

async function verifySecret(user: any, secret: string): Promise<boolean> {
  if (!secret) return false;
  if (user.password && (await bcrypt.compare(secret, user.password))) return true;
  if (user.pin_hash && /^\d{4,6}$/.test(secret) && !user.pin_locked) return bcrypt.compare(secret, user.pin_hash);
  return false;
}

/** The owner or accountant approves the lines of a cart at the counter (password or PIN). */
export async function grantApproval(tenantId: string, body: { approver: string; secret: string; items: SaleLineIn[]; discountTotal?: number }, requestedBy: string | null) {
  const db = getDatabaseService();
  const reasons = await approvalReasons(db, tenantId, body.items ?? [], body.discountTotal ?? 0);
  if (!reasons.length) throw new CashDrawerRefused('APPROVAL_NOT_NEEDED', 'This cart needs no approval.', 400);
  const approver = (await db.query(
    `SELECT id, name, role, password, pin_hash, pin_locked, is_active FROM users WHERE tenant_id = $1 AND (username = $2 OR id = $2)`,
    [tenantId, String(body.approver ?? '').trim()]
  ))[0];
  if (!approver || approver.is_active === false || !['admin', 'accountant'].includes(approver.role)) {
    throw new CashDrawerRefused('APPROVER_INVALID', 'Only the owner or an accountant can approve.', 403);
  }
  if (!(await verifySecret(approver, String(body.secret ?? '')))) throw new CashDrawerRefused('APPROVER_SECRET_WRONG', 'Wrong password or PIN.', 403);
  const token = randomBytes(24).toString('hex');
  await db.query(
    `INSERT INTO pos_approvals (tenant_id, token_hash, cart_hash, reasons, approver_id, requested_by, expires_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW() + INTERVAL '10 minutes')`,
    [tenantId, sha(token), cartHash(body.items ?? []), JSON.stringify(reasons), approver.id, requestedBy]
  );
  await writeAudit(db, tenantId, {
    entity: 'pos_approval', entityId: cartHash(body.items ?? []).slice(0, 16), action: 'pos_approval_granted',
    actor: requestedBy ? { id: requestedBy, name: '', role: 'pos_cashier' } : null, approver: { id: approver.id, name: approver.name },
    after: { reasons },
  });
  return { approvalToken: token, reasons, approver: approver.name };
}

// ── Quick PIN ──
export async function quickPinEnabled(tenantId: string): Promise<boolean> {
  const r = (await getDatabaseService().query(`SELECT quick_pin_enabled FROM pos_settings WHERE tenant_id = $1`, [tenantId]))[0];
  return !!r?.quick_pin_enabled;
}

export async function setOwnPin(tenantId: string, userId: string, pin: string, currentPassword: string) {
  if (!/^\d{4,6}$/.test(String(pin ?? ''))) throw new CashDrawerRefused('PIN_INVALID', 'A PIN is 4 to 6 digits.', 400);
  const db = getDatabaseService();
  const u = (await db.query(`SELECT id, password FROM users WHERE tenant_id = $1 AND id = $2`, [tenantId, userId]))[0];
  if (!u || !(await bcrypt.compare(String(currentPassword ?? ''), u.password))) throw new CashDrawerRefused('PASSWORD_WRONG', 'Your current password is needed to set a PIN.', 403);
  await db.query(`UPDATE users SET pin_hash = $3, pin_failed_count = 0, pin_locked = FALSE, updated_at = NOW() WHERE tenant_id = $1 AND id = $2`, [tenantId, userId, await bcrypt.hash(String(pin), 10)]);
  await writeAudit(db, tenantId, { entity: 'user', entityId: userId, action: 'pin_set', actor: { id: userId, name: '', role: '' } });
  return { ok: true };
}

export async function resetPin(tenantId: string, ownerId: string, userId: string) {
  const db = getDatabaseService();
  await db.query(`UPDATE users SET pin_hash = NULL, pin_failed_count = 0, pin_locked = FALSE, updated_at = NOW() WHERE tenant_id = $1 AND id = $2`, [tenantId, userId]);
  await writeAudit(db, tenantId, { entity: 'user', entityId: userId, action: 'pin_reset', actor: { id: ownerId, name: '', role: 'admin' } });
  return { ok: true };
}

/** Check a PIN for a user of this shop; counts failures and locks PIN sign-in after 5. Returns the user row when right. */
export async function checkPin(tenantId: string, userId: string, pin: string) {
  const db = getDatabaseService();
  const u = (await db.query(
    `SELECT id, tenant_id, username, name, role, is_active, pin_hash, pin_failed_count, pin_locked FROM users WHERE tenant_id = $1 AND id = $2`,
    [tenantId, userId]
  ))[0];
  if (!u || u.is_active === false) throw new CashDrawerRefused('PIN_USER_INVALID', 'Choose a user of this shop.', 400);
  if (!u.pin_hash) throw new CashDrawerRefused('PIN_NOT_SET', `${u.name} has no PIN yet. Sign in with the password, then set a PIN.`, 409);
  if (u.pin_locked) throw new CashDrawerRefused('PIN_LOCKED', 'Too many wrong PINs. Sign in with your password to unlock the PIN.', 423);
  const ok = /^\d{4,6}$/.test(String(pin ?? '')) && (await bcrypt.compare(String(pin), u.pin_hash));
  if (!ok) {
    const n = Number(u.pin_failed_count ?? 0) + 1;
    await db.query(`UPDATE users SET pin_failed_count = $3, pin_locked = $4 WHERE tenant_id = $1 AND id = $2`, [tenantId, userId, n, n >= 5]);
    throw new CashDrawerRefused(n >= 5 ? 'PIN_LOCKED' : 'PIN_WRONG', n >= 5 ? 'Too many wrong PINs. Sign in with your password to unlock the PIN.' : `Wrong PIN (${5 - n} tr${5 - n === 1 ? 'y' : 'ies'} left).`, n >= 5 ? 423 : 403);
  }
  await db.query(`UPDATE users SET pin_failed_count = 0 WHERE tenant_id = $1 AND id = $2`, [tenantId, userId]);
  return u;
}
