/**
 * Counter cash in Simple (UAT F10/F11/F12): every cash movement at the counter belongs to exactly one drawer (an open
 * shift) that the server derives and checks; the client can only *request* one. A documented safe movement (owner,
 * with a note) is the only cash outside a drawer, and it is recorded as such, never as counter cash.
 */
import { readEdition } from '../config/edition.js';

/** A cash movement the server refuses; `code` is stable for the client. */
export class CashDrawerRefused extends Error {
  constructor(public code: string, message: string, public statusCode = 409) {
    super(message);
  }
}

export interface DrawerShift {
  id: string;
  terminal_id: string | null;
  cashier_id: string;
}

/** Where cash went or came from: a drawer (open shift) or the safe (documented, owner only). */
export type CashSource = { kind: 'drawer'; shift: DrawerShift } | { kind: 'safe'; note: string };

/** What the client may ask for; checked here. */
export interface CashSourceRequest {
  shiftId?: string | null;
  safe?: boolean;
  note?: string | null;
}

/**
 * uat.30 (outside Simple): a correction of an entry kept outside any drawer stays outside too. Made by the server only: a
 * request from a client (JSON) can never be one of these.
 */
const keptOutside = new WeakSet<object>();
/** uat.30 F-1 (outside Simple, server-made only): an edit's new entry goes through the drawer its reversal used. */
const sameDrawer = new WeakMap<object, string>();
export function sameDrawerRequest(shiftId: string): CashSourceRequest {
  const r: CashSourceRequest = {};
  sameDrawer.set(r, shiftId);
  return r;
}
export function keepOutsideDrawerRequest(): CashSourceRequest {
  const r: CashSourceRequest = {};
  keptOutside.add(r);
  return r;
}

export const counterCashRuleApplies = () => readEdition() === 'simple';

const PURPOSE_TEXT: Record<string, string> = {
  sale: 'a cash sale',
  refund: 'a cash refund',
  receipt: 'cash received',
  correction: 'this correction’s cash',
  expense: 'a cash expense',
  supplier: 'a cash payment to a supplier',
};

/**
 * The open shift whose drawer the cash goes into or comes out of: the one requested (it must exist, be open, and for a
 * cashier be their own), else the user's own open shift. The shift row is share-locked: closeShift (FOR UPDATE) waits for
 * the movement, while sales and corrections of the same drawer never block one another (no lock-order deadlock).
 */
export async function resolveCounterDrawer(
  client: any,
  tenantId: string,
  userId: string | null | undefined,
  role: string | null | undefined,
  requestedShiftId: string | null | undefined,
  purpose: keyof typeof PURPOSE_TEXT
): Promise<DrawerShift> {
  if (!userId) throw new CashDrawerRefused('CASH_NEEDS_SHIFT', 'Sign in first.', 401);
  const what = PURPOSE_TEXT[purpose] ?? 'cash';
  const isAdmin = role === 'admin';
  const requested = requestedShiftId ? String(requestedShiftId).trim() : '';
  if (requested) {
    const sh = (await client.query(
      `SELECT id, terminal_id, cashier_id, status, is_day FROM cashier_shifts WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
      [tenantId, requested]
    ))[0];
    if (!sh) throw new CashDrawerRefused('DRAWER_NOT_FOUND', `The shift given for ${what} does not exist.`, 400);
    // WP-21: Simple's day is the shop's one drawer, whoever opened it.
    if (!isAdmin && sh.cashier_id !== userId && !sh.is_day) {
      throw new CashDrawerRefused('NOT_YOUR_DRAWER', `You can only use your own open shift for ${what}.`, 403);
    }
    if (sh.status !== 'open') {
      throw new CashDrawerRefused('DRAWER_CLOSED', `That shift is closed and its Z report is final; ${what} must go through an open shift.`);
    }
    return sh;
  }
  const own = await client.query(
    `SELECT id, terminal_id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND cashier_id = $2 AND status = 'open' ORDER BY opening_time FOR SHARE`,
    [tenantId, userId]
  );
  if (own.length === 1) return own[0];
  if (own.length > 1) {
    throw new CashDrawerRefused('SEVERAL_OPEN_SHIFTS', `You have more than one open shift. Choose the shift whose drawer takes ${what}.`);
  }
  const code = purpose === 'refund' ? 'CASH_REFUND_NEEDS_SHIFT' : 'CASH_NEEDS_SHIFT';
  if (counterCashRuleApplies()) {
    // WP-21: in Simple the open day is the drawer for everyone. The day is never opened here: someone allowed to must
    // confirm its opening cash on Day Summary.
    const day = await openDay(client, tenantId, true);
    if (day) return day;
    throw new CashDrawerRefused(code, `The day is not open, so ${what} has no drawer. Open the day on Day Summary (the owner or a cashier allowed to) and confirm the opening cash.`);
  }
  throw new CashDrawerRefused(
    code,
    isAdmin
      ? `${what[0].toUpperCase()}${what.slice(1)} goes through a drawer: start your shift, or choose the open shift whose drawer it is.`
      : `Start your shift first: ${what} goes through your drawer.`
  );
}

/** Simple's open day (WP-21), share-locked when asked, like any drawer. */
export async function openDay(client: any, tenantId: string, lock = false): Promise<DrawerShift | null> {
  const rows = await client.query(
    `SELECT id, terminal_id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND is_day AND status = 'open'${lock ? ' FOR SHARE' : ''}`,
    [tenantId]
  );
  return rows[0] ?? null;
}

/** A drawer, or — for the owner only, with a note — the safe. */
export async function resolveCashSource(
  client: any,
  tenantId: string,
  userId: string | null | undefined,
  role: string | null | undefined,
  req: CashSourceRequest | null | undefined,
  purpose: keyof typeof PURPOSE_TEXT
): Promise<CashSource> {
  if (req?.safe) {
    if (role !== 'admin') throw new CashDrawerRefused('SAFE_OWNER_ONLY', 'Only the owner can record cash to or from the safe.', 403);
    const note = String(req.note ?? '').trim();
    if (note.length < 5) throw new CashDrawerRefused('SAFE_NOTE_REQUIRED', 'Say why this cash goes to or from the safe (note).', 400);
    return { kind: 'safe', note };
  }
  return { kind: 'drawer', shift: await resolveCounterDrawer(client, tenantId, userId, role, req?.shiftId, purpose) };
}

/**
 * uat.30 (N-1, N-2, N-6): counter cash outside Simple (Network, Cloud). Simple keeps resolveCashSource unchanged. The two
 * working choices, in one place, for the owner to confirm (they are his to decide):
 */
export const COUNTER_CASH_OUTSIDE_SIMPLE = {
  /** Someone with exactly one open shift who chose nothing: the cash goes through that drawer. */
  defaultToOwnDrawer: true,
  /** No drawer and no safe chosen (no open shift, or several and none named): kept, unattached as before uat.30. */
  allowUnattached: true,
};

/**
 * Where counter cash goes, in every edition. Simple: resolveCashSource, exactly as before. Network and Cloud: an explicit
 * choice is checked exactly as in Simple (the safe: owner only, with a note; a drawer: open, and a cashier's own), else the
 * user's own single open shift, else null: the movement is kept, unattached, with no new refusal.
 */
export async function counterCashSource(
  client: any,
  tenantId: string,
  userId: string | null | undefined,
  role: string | null | undefined,
  req: CashSourceRequest | null | undefined,
  purpose: keyof typeof PURPOSE_TEXT
): Promise<CashSource | null> {
  if (!counterCashRuleApplies() && req && keptOutside.has(req)) return null;
  if (!counterCashRuleApplies() && req && sameDrawer.has(req)) {
    const sh = (await client.query(
      `SELECT id, terminal_id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND id = $2 AND status = 'open' FOR SHARE`,
      [tenantId, sameDrawer.get(req)]
    ))[0];
    return sh ? { kind: 'drawer', shift: sh } : null;
  }
  if (counterCashRuleApplies() || req?.safe || req?.shiftId) return resolveCashSource(client, tenantId, userId, role, req, purpose);
  if (userId && COUNTER_CASH_OUTSIDE_SIMPLE.defaultToOwnDrawer) {
    const own = await client.query(
      `SELECT id, terminal_id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND cashier_id = $2 AND status = 'open' ORDER BY opening_time FOR SHARE`,
      [tenantId, userId]
    );
    if (own.length === 1) return { kind: 'drawer', shift: own[0] };
  }
  if (COUNTER_CASH_OUTSIDE_SIMPLE.allowUnattached) return null;
  return resolveCashSource(client, tenantId, userId, role, req, purpose);
}

/** Shop cash accounts (account_type Cash) and their chart accounts, for telling counter cash from bank money. */
export async function cashAccountIds(client: any, tenantId: string): Promise<{ shopIds: Set<string>; chartIds: Set<string> }> {
  const rows = await client.query(`SELECT id, chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND account_type = 'Cash'`, [tenantId]);
  return { shopIds: new Set(rows.map((r: any) => r.id)), chartIds: new Set(rows.map((r: any) => r.chart_account_id).filter(Boolean)) };
}

/**
 * Cash in a sale's tenders, as createSale posts them (capped at the grand total; a tender with no account goes to the
 * Cash account; khata/credit brings no cash).
 */
export async function saleCashAmount(client: any, tenantId: string, sale: { paymentMethod?: string | null; paymentDetails?: any[]; grandTotal: number }): Promise<number> {
  const method = String(sale.paymentMethod ?? '').toLowerCase();
  const details = Array.isArray(sale.paymentDetails) ? sale.paymentDetails : [];
  if (!details.length && (method.includes('khata') || method === 'credit')) return 0;
  const tenders = details.length ? details : [{ method: sale.paymentMethod || 'Cash', amount: sale.grandTotal }];
  const cash = await cashAccountIds(client, tenantId);
  let remaining = Number(sale.grandTotal) || 0;
  let total = 0;
  for (const t of tenders) {
    if (remaining <= 0.005) break;
    const amount = Math.min(Number(t.amount) || 0, remaining);
    remaining -= amount;
    const m = String(t.method ?? t.type ?? '').toLowerCase();
    let isCash: boolean;
    if (m.includes('khata') || m === 'credit') isCash = false;
    else if (t.bankAccountId) isCash = cash.shopIds.has(String(t.bankAccountId));
    else if (t.chartAccountId) isCash = cash.chartIds.has(String(t.chartAccountId));
    else isCash = m === '' || m === 'cash';
    if (isCash) total += amount;
  }
  return Math.round(total * 100) / 100;
}
