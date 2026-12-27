/**
 * Where a Simple sale or return correction posts (WP-17b §R.1, owner decision Q1). Simple has one computer,
 * so every shift on its server is this computer's:
 *   - exactly one open shift: the correction attaches to it (the drawer it moves is that shift's);
 *   - none: it posts to the shop's today as a separately identified correction (no shift);
 *   - several (interim data): the actor's own open shift, else refused, never a guess.
 * The open shift rows are locked, so the shift cannot close while the correction posts to it.
 */
import { CorrectionBlocked, fmtDayTime } from './types.js';
import { CashDrawerRefused, cashAccountIds, counterCashRuleApplies, counterCashSource, keepOutsideDrawerRequest, resolveCashSource, sameDrawerRequest, type CashSource, type CashSourceRequest } from '../cashDrawer.js';

export interface CashAttachment extends AttachedShift {
  /** 'drawer' / 'safe' when the correction moves counter cash (UAT F12); null when it moves none. */
  cashSource: 'drawer' | 'safe' | null;
  note: string | null;
  terminalId: string | null;
}

/**
 * UAT F12 (Simple): a correction that moves counter cash posts it through the source it was given — an open drawer the
 * server checks (the corrector's own, or any open one for the owner), or the safe with a note (owner only). Without one
 * it is blocked, listing the open drawers; nothing is attached by guess. A correction that moves no cash attaches as
 * before (attachShift).
 */
export async function attachCashSource(
  tx: any,
  tenantId: string,
  ctx: { actor: { id: string; role: string }; cashSource?: CashSourceRequest | null },
  cashAmount: number,
  opts: { attachWhenNoCash?: boolean; original?: { cashSource: string | null | undefined; shiftId?: string | null } } = {}
): Promise<CashAttachment> {
  if (cashAmount > 0.005 && !counterCashRuleApplies()) {
    // uat.30 (N-1, N-2): outside Simple, the reversal of a cash entry follows the entry it reverses. An entry kept outside any
    // drawer (also one recorded before uat.30) is reversed outside any drawer too, so neither creates a difference; an entry
    // from the safe goes back through the safe (owner); otherwise the drawer or safe chosen, else the actor's own open drawer.
    const amount = Math.round(cashAmount * 100) / 100;
    const orig = opts.original;
    const chosen = !!(ctx.cashSource?.safe || ctx.cashSource?.shiftId);
    let src: CashSource | null = null;
    try {
      if (orig && !orig.cashSource) {
        // An explicit choice is still checked as everywhere (a wrong one is refused), then not used.
        if (chosen) await resolveCashSource(tx, tenantId, ctx.actor.id, ctx.actor.role, ctx.cashSource, 'correction');
        ctx.cashSource = keepOutsideDrawerRequest(); // and an edit's new entry too (khata, expense, supplier payment)
      } else if (orig?.cashSource === 'safe') {
        // An entry made through the safe: its journal now sits on Cash in Safe, so the reversal (its mirror) goes back
        // through the safe, which only the owner records. Anyone else is told, never booked against a drawer or Cash on Hand.
        if (ctx.actor.role !== 'admin' || ctx.cashSource?.shiftId) {
          throw new CorrectionBlocked({
            code: 'SAFE_ENTRY_NEEDS_SOURCE',
            text: `This entry went through the safe, so its PKR ${amount} goes back through the safe. Ask the owner to reverse it (through the safe).`,
          });
        }
        src = { kind: 'safe', note: ctx.cashSource?.note?.trim() || 'Reversal of an entry made through the safe' };
        ctx.cashSource = { safe: true, note: src.note };
      } else {
        // the drawer or safe chosen, else the actor's own open drawer
        src = await counterCashSource(tx, tenantId, ctx.actor.id, ctx.actor.role, ctx.cashSource, 'correction');
        // no drawer of their own: the original entry's drawer, while it is still open
        if (!src && !chosen && orig?.shiftId) {
          const sh = (await tx.query(
            `SELECT id, terminal_id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND id = $2 AND status = 'open' FOR SHARE`,
            [tenantId, orig.shiftId]
          ))[0];
          if (sh) src = { kind: 'drawer', shift: sh };
        }
      }
    } catch (e) {
      if (e instanceof CashDrawerRefused) throw new CorrectionBlocked({ code: e.code, text: e.message });
      throw e;
    }
    if (src) return describeSource(tx, tenantId, src, amount);
  }
  if (!(cashAmount > 0.005) || !counterCashRuleApplies()) {
    if (opts.attachWhenNoCash === false) return { shiftId: null, terminalId: null, cashSource: null, note: null, label: '' };
    return { ...(await attachShift(tx, tenantId, ctx.actor.id)), cashSource: null, note: null, terminalId: null };
  }
  const amount = Math.round(cashAmount * 100) / 100;
  // uat.30 (Simple too): the reversal of an entry made through the safe mirrors a journal that sits on Cash in Safe, so it
  // goes back through the safe (owner). Through a drawer it would leave Cash on Hand high and Cash in Safe low.
  if (opts.original?.cashSource === 'safe' && ctx.cashSource?.shiftId) {
    throw new CorrectionBlocked({
      code: 'SAFE_ENTRY_NEEDS_SOURCE',
      text: `This entry went through the safe, so its PKR ${amount} goes back through the safe. Choose the safe (owner, with a note).`,
    });
  }
  if (!ctx.cashSource || (!ctx.cashSource.safe && !ctx.cashSource.shiftId)) {
    const open = await tx.query(
      `SELECT c.opening_time, u.name AS cashier_name FROM cashier_shifts c LEFT JOIN users u ON u.id = c.cashier_id AND u.tenant_id = c.tenant_id
       WHERE c.tenant_id = $1 AND c.status = 'open' ORDER BY c.opening_time`,
      [tenantId]
    );
    const list = open.map((s: any) => `${s.cashier_name || 'a cashier'} (opened ${fmtDayTime(s.opening_time)})`).join(', ');
    throw new CorrectionBlocked({
      code: 'CASH_SOURCE_REQUIRED',
      text: `This correction moves PKR ${amount} in cash. Choose the open shift whose drawer it goes through${list ? ` (${list})` : ' (none is open)'}, or the safe with a note.`,
    });
  }
  try {
    const src = await resolveCashSource(tx, tenantId, ctx.actor.id, ctx.actor.role, ctx.cashSource, 'correction');
    return await describeSource(tx, tenantId, src, amount);
  } catch (e) {
    if (e instanceof CashDrawerRefused) throw new CorrectionBlocked({ code: e.code, text: e.message });
    throw e;
  }
}

/** The attachment of a correction's cash to the drawer or safe it went through (shared by Simple and the other editions). */
async function describeSource(tx: any, tenantId: string, src: CashSource, amount: number): Promise<CashAttachment> {
  if (src.kind === 'safe') {
    return { shiftId: null, terminalId: null, cashSource: 'safe', note: src.note, label: `Cash PKR ${amount} to or from the safe: ${src.note}` };
  }
  const who = (await tx.query(
    `SELECT c.opening_time, u.name AS cashier_name FROM cashier_shifts c LEFT JOIN users u ON u.id = c.cashier_id AND u.tenant_id = c.tenant_id
     WHERE c.tenant_id = $1 AND c.id = $2`,
    [tenantId, src.shift.id]
  ))[0];
  return {
    shiftId: src.shift.id, terminalId: src.shift.terminal_id, cashSource: 'drawer', note: null,
    label: `Cash PKR ${amount} through the drawer of ${who?.cashier_name || 'the cashier'} (opened ${fmtDayTime(who?.opening_time)})`,
  };
}

/**
 * uat.30 E-1 (every edition): where the new entry of an edit takes its cash when the edited entry went through the safe.
 * Its reversal needs no cash choice (it sits on Cash in Safe), so without this the new entry would fall to a drawer: the
 * owner's new entry defaults to the safe (an explicit choice of theirs still counts); anyone else is refused.
 */
export function editCashRequest(
  ctx: { actor: { id: string; role: string }; cashSource?: CashSourceRequest | null },
  originalCashSource: string | null | undefined,
  reversalShiftId?: string | null
): CashSourceRequest | null {
  if (originalCashSource !== 'safe') {
    // uat.30 F-1 (outside Simple): nothing chosen and the reversal went through a drawer: the new entry uses the same drawer
    // (as khata edits do), so a description-only or amount edit never leaves that drawer short. Explicit, unattached and bank
    // cases are unchanged.
    const chosen = !!(ctx.cashSource?.safe || ctx.cashSource?.shiftId);
    if (!counterCashRuleApplies() && !chosen && reversalShiftId && (ctx.cashSource == null || Object.keys(ctx.cashSource).length === 0)) {
      return sameDrawerRequest(reversalShiftId);
    }
    return ctx.cashSource ?? null;
  }
  if (ctx.actor.role !== 'admin') {
    throw new CorrectionBlocked({
      code: 'SAFE_ENTRY_NEEDS_SOURCE',
      text: 'This entry went through the safe, so its correction goes through the safe. Ask the owner to correct it.',
    });
  }
  if (ctx.cashSource?.safe || ctx.cashSource?.shiftId) return ctx.cashSource;
  return { safe: true, note: 'Correction of an entry made through the safe' };
}

export interface AttachedShift {
  shiftId: string | null;
  label: string;
}

export async function attachShift(tx: any, tenantId: string, actorId: string): Promise<AttachedShift> {
  const open = await tx.query(
    `SELECT c.id, c.cashier_id, c.opening_time, u.name AS cashier_name
     FROM cashier_shifts c LEFT JOIN users u ON u.id = c.cashier_id AND u.tenant_id = c.tenant_id
     WHERE c.tenant_id = $1 AND c.status = 'open' ORDER BY c.opening_time, c.id FOR SHARE OF c`,
    [tenantId]
  );
  const describe = (s: any) =>
    `Posts to the open shift of ${s.cashier_name || 'the cashier'} (opened ${fmtDayTime(s.opening_time)})`;
  if (open.length === 0) {
    return { shiftId: null, label: "No shift is open: posts to today as a separate correction, outside any shift" };
  }
  if (open.length === 1) return { shiftId: open[0].id, label: describe(open[0]) };
  const mine = open.filter((s: any) => s.cashier_id === actorId);
  if (mine.length === 1) return { shiftId: mine[0].id, label: describe(mine[0]) };
  throw new CorrectionBlocked({
    code: 'SHIFT_AMBIGUOUS',
    text: 'Several shifts are open on this computer. Close the ones not in use, or make the correction from the shift that holds the drawer.',
  });
}

/**
 * WP-21-D7: a correction that puts cash paid out of a drawer back in (reversing a cash expense or a cash supplier
 * payment) goes through a drawer or the safe, like sale and khata corrections. A drawer gets a negative cash-out row, so
 * its expected cash rises by the amount; the safe is handled by the runner (Cash in Safe). A payment from a bank or
 * wallet account moves no counter cash and attaches nothing.
 */
export async function putCashBack(
  tx: any,
  tenantId: string,
  ctx: { actor: { id: string; role: string }; cashSource?: CashSourceRequest | null },
  x: { chartAccountId: string; amount: number; description: string; supplierPaymentId?: string | null; expenseId?: string | null; originalCashSource?: string | null; originalShiftId?: string | null }
): Promise<CashAttachment> {
  const cash = await cashAccountIds(tx, tenantId);
  const isCash = cash.chartIds.has(String(x.chartAccountId));
  const source = await attachCashSource(tx, tenantId, ctx, isCash ? x.amount : 0, { attachWhenNoCash: false, original: { cashSource: x.originalCashSource ?? null, shiftId: x.originalShiftId ?? null } });
  if (source.cashSource === 'drawer' && source.shiftId) {
    await tx.query(
      `INSERT INTO shift_expenses (tenant_id, shift_id, amount, description, recorded_by, supplier_payment_id, expense_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, source.shiftId, -Math.round(x.amount * 100) / 100, x.description, ctx.actor.id, x.supplierPaymentId ?? null, x.expenseId ?? null]
    );
  }
  return source;
}
