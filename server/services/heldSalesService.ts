/**
 * Held offline sales (Simple). A sale queued offline (sale number SALE-OFF-…) that reaches the server when no drawer can
 * take it — its shift closed meanwhile, or the named shift is missing or not the seller's — is kept here exactly as sent,
 * with nothing booked, instead of being refused and retried forever. Retries of the same sale number are answered from
 * here (held / posted / declined), so a queued sale can never post twice. The owner reviews each one and posts it —
 * into an open drawer they choose, into the safe (note), or as the cash counted in the closed shift's overage — or
 * declines it. Posting happens today (the time it was rung is kept as rung_at); a closed shift's Z is never changed.
 */
import { getDatabaseService } from './databaseService.js';
import { CashDrawerRefused, cashAccountIds, saleCashAmount } from './cashDrawer.js';
import { writeAudit } from './corrections/audit.js';
import { COA } from '../constants/accountCodes.js';
import { hasFeature } from '../config/edition.js';

/** Refusals of an offline replay that mean "no drawer can take it now" (hold), not "this sale is wrong" (refuse). */
export const HOLD_CODES = new Set(['DRAWER_CLOSED', 'DRAWER_NOT_FOUND', 'NOT_YOUR_DRAWER', 'SEVERAL_OPEN_SHIFTS', 'CASH_NEEDS_SHIFT']);
export const isOfflineReplay = (saleNumber: unknown) => /^SALE-OFF-/.test(String(saleNumber ?? ''));

/**
 * Held-sale review is switched OFF in every edition (feature `heldSaleReview`, owner decision 2026-09-28: Simple and
 * Network no longer queue sales; Cloud needs its own decision). The code is kept; only its own tests, run by the test
 * runner with MYSHOP_TEST_HELD_SALE_REVIEW=1, switch it on. No production setting enables it.
 */
export function heldSaleReviewOn(): boolean {
  return hasFeature('heldSaleReview') || (process.env.VITEST === 'true' && process.env.MYSHOP_TEST_HELD_SALE_REVIEW === '1');
}

const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;

/** Why a queued sale is held, in the till's and the owner's words (the drawer rule's own text is for live sales). */
export function heldReasonText(code?: string, text?: string) {
  switch (code) {
    case 'DRAWER_CLOSED': return 'its shift closed before it reached the server';
    case 'CASH_NEEDS_SHIFT': return 'it reached the server without its shift and no shift of that cashier is open';
    case 'DRAWER_NOT_FOUND': return 'the shift it names does not exist';
    case 'NOT_YOUR_DRAWER': return "the shift it names is another cashier's";
    case 'SEVERAL_OPEN_SHIFTS': return 'that cashier has several open shifts, so the drawer is not clear';
    default: return String(text ?? 'no open drawer can take it').replace(/[.\s]+$/, '');
  }
}

export function heldRefusal(row: { id: string; status: string; reason_code?: string; reason_text?: string }) {
  if (row.status === 'declined') {
    return new CashDrawerRefused('SALE_DECLINED', 'The owner declined this offline sale; it was not posted. It stays listed until you dismiss it.', 409);
  }
  return Object.assign(
    new CashDrawerRefused(
      'SALE_HELD_FOR_REVIEW',
      `Held for the owner's review, not posted: ${heldReasonText(row.reason_code, row.reason_text)}. The owner will post or decline it.`,
      409
    ),
    { heldId: row.id }
  );
}

/** A held entry for this sale number, or null. */
export async function findHeld(db: any, tenantId: string, saleNumber: string) {
  return (await db.query(`SELECT * FROM held_sales WHERE tenant_id = $1 AND sale_number = $2`, [tenantId, saleNumber]))[0] ?? null;
}

/** Keep the refused offline sale (first time) or count the retry (again); never books anything. */
export async function recordHeld(db: any, tenantId: string, sale: any, refusal: CashDrawerRefused) {
  const cash = await saleCashAmount(db, tenantId, { paymentMethod: sale.paymentMethod, paymentDetails: sale.paymentDetails, grandTotal: n(sale.grandTotal) });
  const rungAt = sale.createdAt && !Number.isNaN(Date.parse(sale.createdAt)) ? sale.createdAt : null;
  const { userId: _u, userRole: _r, ...payload } = sale;
  // The till sent no shift (it lost it while offline): as evidence, the shift open for this cashier on this counter when
  // the sale was rung — so the owner can see which count its cash was in. Marked as inferred; nothing is assigned.
  let shiftId: string | null = sale.shiftId ?? null;
  let inferred = false;
  if (!shiftId && rungAt && sale.userId) {
    const guess = (await db.query(
      `SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND cashier_id = $2 AND ($3::text IS NULL OR terminal_id = $3)
         AND opening_time <= $4::timestamptz AND (closing_time IS NULL OR closing_time >= $4::timestamptz)
       ORDER BY opening_time DESC LIMIT 2`,
      [tenantId, sale.userId, sale.terminalId ?? null, rungAt]
    )) as any[];
    if (guess.length === 1) {
      shiftId = guess[0].id;
      inferred = true;
    }
  }
  const rows = await db.query(
    `INSERT INTO held_sales (tenant_id, sale_number, payload, rung_at, user_id, requested_shift_id, requested_terminal_id, grand_total, cash_amount, reason_code, reason_text, shift_inferred)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (tenant_id, sale_number) DO UPDATE SET attempts = held_sales.attempts + 1, last_seen_at = NOW()
     RETURNING *`,
    [tenantId, sale.saleNumber, JSON.stringify(payload), rungAt, sale.userId ?? null, shiftId, sale.terminalId ?? null,
      n(sale.grandTotal), cash, refusal.code, refusal.message, inferred]
  );
  return rows[0];
}

export async function bumpHeld(db: any, tenantId: string, id: string) {
  await db.query(`UPDATE held_sales SET attempts = attempts + 1, last_seen_at = NOW() WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
}

/** Overage of a closed shift not yet applied to held sales. */
async function overageAvailable(db: any, tenantId: string, shiftId: string | null): Promise<number> {
  if (!shiftId) return 0;
  const sh = (await db.query(`SELECT status, variance_amount FROM cashier_shifts WHERE tenant_id = $1 AND id = $2`, [tenantId, shiftId]))[0];
  if (!sh || sh.status !== 'closed') return 0;
  const used = n((await db.query(`SELECT COALESCE(SUM(amount), 0) AS v FROM shift_overage_settlements WHERE tenant_id = $1 AND shift_id = $2`, [tenantId, shiftId]))[0].v);
  return Math.max(0, n(n(sh.variance_amount) - used));
}

/** Thrown at the end of a preview's transaction to roll it back, carrying what the post would book. */
class HeldPreview extends Error {
  constructor(public preview: any) {
    super('held sale preview');
  }
}

/** Figures a post changes, read through `db` (outside the transaction: before; inside it: after). */
async function figures(db: any, tenantId: string, productIds: string[], shiftId: string | null) {
  const cash = (await db.query(
    `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id
     WHERE le.tenant_id = $1 AND a.code = $2`,
    [tenantId, COA.CASH_ON_HAND]
  ))[0];
  // WP-21-D5: a post into the safe moves Cash in Safe, not Cash on Hand; the preview shows both.
  const safe = (await db.query(
    `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id
     WHERE le.tenant_id = $1 AND a.code = $2`,
    [tenantId, COA.CASH_IN_SAFE]
  ))[0];
  const stored = (await db.query(`SELECT balance FROM shop_bank_accounts WHERE tenant_id = $1 AND account_type = 'Cash' ORDER BY created_at LIMIT 1`, [tenantId]))[0];
  const stock = await db.query(
    `SELECT p.id, p.name, COALESCE(SUM(i.quantity_on_hand), 0) AS q FROM shop_products p
     LEFT JOIN shop_inventory i ON i.product_id = p.id AND i.tenant_id = p.tenant_id
     WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) GROUP BY p.id, p.name`,
    [tenantId, productIds]
  );
  const z = shiftId
    ? (await db.query(`SELECT md5(COALESCE(z_snapshot::text, '')) AS z FROM cashier_shifts WHERE tenant_id = $1 AND id = $2`, [tenantId, shiftId]))[0]?.z ?? null
    : null;
  return {
    cashOnHand: n(cash?.v),
    cashInSafe: n(safe?.v),
    storedCash: stored ? n(stored.balance) : null,
    stock: new Map<string, { name: string; q: number }>((stock as any[]).map((r) => [r.id, { name: r.name, q: n(r.q) }])),
    z,
    overage: await overageAvailable(db, tenantId, shiftId),
  };
}

export type HeldPostInput = { mode: 'closed_shift' | 'drawer' | 'safe' | 'no_cash'; shiftId?: string; note?: string; reason: string; actor: { id: string; role: string; name?: string } };

/**
 * What the owner says happened physically before declining. A decline books nothing, so it is only allowed for a sale
 * that did not happen: the goods are still in the shop and no cash from it was kept. Anything else is a real sale and
 * must be posted (a decline would leave the stock too high and its cash unexplained).
 */
export type HeldDeclineInput = {
  reason: string;
  goodsTaken?: 'yes' | 'no' | 'unknown';
  cashKept?: 'yes' | 'no' | 'unknown';
  overageNotThisSale?: boolean;
  actor: { id: string; role: string; name?: string };
};

export class HeldSalesService {
  private db = getDatabaseService();

  /** The owner's review list: each held sale with the evidence needed to decide. */
  async list(tenantId: string, status: 'held' | 'all' = 'held') {
    const rows = await this.db.query(
      `SELECT h.*, u.username AS cashier, u.name AS cashier_name FROM held_sales h LEFT JOIN users u ON u.id = h.user_id AND u.tenant_id = h.tenant_id
       WHERE h.tenant_id = $1 ${status === 'held' ? `AND h.status = 'held'` : ''} ORDER BY h.first_seen_at`,
      [tenantId]
    );
    const out = [];
    for (const h of rows as any[]) {
      const p = typeof h.payload === 'string' ? JSON.parse(h.payload) : h.payload;
      const ids = (p.items ?? []).map((i: any) => i.productId);
      const names = new Map((await this.db.query(`SELECT id, name FROM shop_products WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, ids])).map((r: any) => [r.id, r.name]));
      const sh = h.requested_shift_id
        ? (await this.db.query(
            `SELECT c.id, c.status, c.opening_time, c.closing_time, c.opening_cash, c.closing_cash_expected, c.closing_cash_actual, c.variance_amount,
                    u.username AS cashier, t.name AS terminal
             FROM cashier_shifts c LEFT JOIN users u ON u.id = c.cashier_id AND u.tenant_id = c.tenant_id
             LEFT JOIN shop_terminals t ON t.id = c.terminal_id AND t.tenant_id = c.tenant_id WHERE c.tenant_id = $1 AND c.id = $2`,
            [tenantId, h.requested_shift_id]
          ))[0] ?? null
        : null;
      const posted = (await this.db.query(`SELECT id, created_at FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2`, [tenantId, h.sale_number]))[0] ?? null;
      out.push({
        id: h.id, saleNumber: h.sale_number, status: h.status, rungAt: h.rung_at, firstSeenAt: h.first_seen_at, lastSeenAt: h.last_seen_at,
        attempts: h.attempts, cashier: h.cashier_name || h.cashier, grandTotal: n(h.grand_total), cashAmount: n(h.cash_amount),
        reason: heldReasonText(h.reason_code, h.reason_text), reasonCode: h.reason_code,
        items: (p.items ?? []).map((i: any) => ({ productId: i.productId, name: names.get(i.productId) ?? i.productId, quantity: n(i.quantity), unitPrice: n(i.unitPrice), subtotal: n(i.subtotal) })),
        tenders: (p.paymentDetails ?? []).map((d: any) => ({ method: d.method, amount: n(d.amount) })),
        customerId: p.customerId ?? null,
        requestedShift: sh && {
          id: sh.id, status: sh.status, cashier: sh.cashier, terminal: sh.terminal, openedAt: sh.opening_time, closedAt: sh.closing_time,
          openingCash: n(sh.opening_cash), expectedAtClose: sh.closing_cash_expected == null ? null : n(sh.closing_cash_expected),
          countedAtClose: sh.closing_cash_actual == null ? null : n(sh.closing_cash_actual), varianceAtClose: sh.variance_amount == null ? null : n(sh.variance_amount),
          overageAvailable: await overageAvailable(this.db, tenantId, sh.id),
          inferred: !!h.shift_inferred,
        },
        everPosted: posted ? { saleId: posted.id, postedAt: posted.created_at } : null,
        resolution: h.resolution,
        resolvedAt: h.resolved_at,
      });
    }
    return out;
  }

  /**
   * Post a held sale today, the owner saying where its cash is:
   *  - 'closed_shift': it was counted in the closed shift's overage — the sale is booked and that much overage income is
   *    moved to sales (Cash on Hand unchanged: the cash is already in the books through the overage);
   *  - 'drawer': it is in an open drawer the owner names; 'safe': it is in the safe (note).
   * A sale with no cash needs no source. Audited; the original sale number and rung time are kept; the closed shift is
   * not changed.
   */
  async post(tenantId: string, id: string, input: HeldPostInput) {
    return this.run(tenantId, id, input, false);
  }

  /**
   * What posting with this choice would book — run for real inside a transaction that is then rolled back, so the
   * figures are the ones a post would produce: the journal lines, Cash on Hand (ledger and stored balance), stock, the
   * drawer that would take the cash, the closed shift's overage, and whether the closed Z would change (it never does).
   */
  async preview(tenantId: string, id: string, input: Omit<HeldPostInput, 'reason'> & { reason?: string }) {
    return this.run(tenantId, id, { ...input, reason: input.reason && input.reason.trim().length >= 5 ? input.reason : 'preview only' }, true);
  }

  private async run(tenantId: string, id: string, input: HeldPostInput, preview: boolean): Promise<any> {
    if (input.actor.role !== 'admin') throw new CashDrawerRefused('OWNER_ONLY', 'Only the owner can post a held sale.', 403);
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 5) throw new CashDrawerRefused('REASON_REQUIRED', 'Say why and where this sale is posted (reason).', 400);
    const h = (await this.db.query(`SELECT * FROM held_sales WHERE tenant_id = $1 AND id = $2`, [tenantId, id]))[0];
    if (!h) throw new CashDrawerRefused('NOT_FOUND', 'Held sale not found.', 404);
    if (h.status !== 'held') throw new CashDrawerRefused('ALREADY_RESOLVED', `This held sale was already ${h.status}.`, 409);
    const cash = n(h.cash_amount);
    if (cash > 0 && input.mode === 'no_cash') throw new CashDrawerRefused('CASH_SOURCE_REQUIRED', `This sale took PKR ${cash} in cash: say where that cash is.`, 400);
    if (input.mode === 'safe' && String(input.note ?? '').trim().length < 5) throw new CashDrawerRefused('SAFE_NOTE_REQUIRED', 'Say why this cash is in the safe (note).', 400);
    const payload = typeof h.payload === 'string' ? JSON.parse(h.payload) : h.payload;
    const productIds: string[] = [...new Set<string>((payload.items ?? []).map((i: any) => String(i.productId)))];
    const before = preview ? await figures(this.db, tenantId, productIds, h.requested_shift_id) : null;
    const { getShopService } = await import('./shopService.js');
    let result: any;
    try {
    result = await getShopService().createSale(
      tenantId,
      { ...payload, saleNumber: h.sale_number, userId: h.user_id, userRole: 'pos_cashier' },
      {
        held: {
          heldId: h.id, mode: input.mode, ownerId: input.actor.id, shiftId: input.shiftId ?? null, note: input.note ?? null, rungAt: h.rung_at,
          inTransaction: async (client: any, saleId: string) => {
            const locked = (await client.query(`SELECT status FROM held_sales WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]))[0];
            if (locked?.status !== 'held') throw new CashDrawerRefused('ALREADY_RESOLVED', 'This held sale was already resolved.', 409);
            let settlement: { shiftId: string; amount: number; journalId: string } | null = null;
            if (input.mode === 'closed_shift') {
              if (!h.requested_shift_id) throw new CashDrawerRefused('NO_CLOSED_SHIFT', 'This held sale names no shift.', 400);
              await client.query(`SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, h.requested_shift_id]);
              const available = await overageAvailable(client, tenantId, h.requested_shift_id);
              if (available + 0.005 < cash) {
                throw new CashDrawerRefused(
                  'OVERAGE_NOT_ENOUGH',
                  `The closed shift's unexplained overage is PKR ${available}, less than this sale's PKR ${cash} cash. Choose where the cash is instead (an open drawer or the safe).`
                );
              }
              const { getAccountingService } = await import('./accountingService.js');
              const acc = getAccountingService();
              const overAcc = await acc.getOrCreateAccountByCode(tenantId, COA.CASH_OVERAGE_INCOME, 'Cash Overage Income', 'Income', client);
              const cashAcc = await acc.getOrCreateAccountByCode(tenantId, COA.CASH_ON_HAND, 'Cash on Hand', 'Asset', client);
              const j = await client.query(
                `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
                 VALUES ($1, NOW(), $2, $3, 'HeldSale', $4, 'Posted') RETURNING id`,
                [tenantId, `HELD-${h.sale_number}`, `Held sale ${h.sale_number}: its cash was counted in the overage of shift ${String(h.requested_shift_id).slice(0, 8)}`, id]
              );
              await client.query('INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)', [tenantId, j[0].id, overAcc, cash]);
              await client.query('INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)', [tenantId, j[0].id, cashAcc, cash]);
              await acc.moveLinkedBankBalance(tenantId, cashAcc, -cash, client);
              await client.query(`INSERT INTO shift_overage_settlements (tenant_id, shift_id, held_sale_id, amount, journal_entry_id) VALUES ($1, $2, $3, $4, $5)`, [
                tenantId, h.requested_shift_id, id, cash, j[0].id,
              ]);
              settlement = { shiftId: h.requested_shift_id, amount: cash, journalId: j[0].id };
            }
            const resolution = { mode: input.mode, reason, shiftId: input.shiftId ?? null, note: input.note ?? null, saleId, settlement };
            await client.query(
              `UPDATE held_sales SET status = 'posted', posted_sale_id = $1, resolved_at = NOW(), resolved_by = $2, resolution = $3::jsonb WHERE tenant_id = $4 AND id = $5`,
              [saleId, input.actor.id, JSON.stringify(resolution), tenantId, id]
            );
            await writeAudit(client, tenantId, {
              entity: 'held_sale', entityId: id, action: 'held_sale_posted', actor: { id: input.actor.id, name: input.actor.name ?? '', role: input.actor.role }, reason,
              before: { status: 'held', saleNumber: h.sale_number, rungAt: h.rung_at, requestedShiftId: h.requested_shift_id }, after: resolution,
            } as any);
            if (preview && before) {
              const after = await figures(client, tenantId, productIds, h.requested_shift_id);
              const lines = await client.query(
                `SELECT je.source_module, a.code, a.name, le.debit, le.credit FROM journal_entries je
                 JOIN ledger_entries le ON le.journal_entry_id = je.id JOIN accounts a ON a.id = le.account_id
                 WHERE je.tenant_id = $1 AND je.source_id::text = ANY($2::text[]) ORDER BY je.source_module DESC, a.code`,
                [tenantId, [saleId, id]]
              );
              const drawer = (await client.query(
                `SELECT s.shift_id, u.username AS cashier, t.name AS terminal FROM shop_sales s
                 LEFT JOIN cashier_shifts c ON c.id = s.shift_id AND c.tenant_id = s.tenant_id
                 LEFT JOIN users u ON u.id = c.cashier_id AND u.tenant_id = c.tenant_id
                 LEFT JOIN shop_terminals t ON t.id = c.terminal_id AND t.tenant_id = c.tenant_id
                 WHERE s.tenant_id = $1 AND s.id = $2`,
                [tenantId, saleId]
              ))[0];
              throw new HeldPreview({
                heldId: id, mode: input.mode, preview: true,
                lines: (lines as any[]).map((l) => ({ source: l.source_module, code: l.code, account: l.name, debit: n(l.debit), credit: n(l.credit) })),
                cashOnHand: { before: before.cashOnHand, after: after.cashOnHand },
                cashInSafe: { before: before.cashInSafe, after: after.cashInSafe },
                storedCash: { before: before.storedCash, after: after.storedCash },
                stock: productIds.map((pid) => ({ productId: pid, name: after.stock.get(pid)?.name ?? before.stock.get(pid)?.name ?? pid, before: before.stock.get(pid)?.q ?? 0, after: after.stock.get(pid)?.q ?? 0 })),
                drawer: drawer?.shift_id ? { shiftId: drawer.shift_id, cashier: drawer.cashier, terminal: drawer.terminal, cashIn: cash } : null,
                closedShift: h.requested_shift_id ? { shiftId: h.requested_shift_id, overageBefore: before.overage, overageAfter: after.overage, zUnchanged: before.z === after.z } : null,
              });
            }
          },
        },
      }
    );
    } catch (e) {
      if (e instanceof HeldPreview) return e.preview;
      throw e;
    }
    return { heldId: id, saleId: result.id, mode: input.mode };
  }

  async decline(tenantId: string, id: string, input: HeldDeclineInput) {
    if (input.actor.role !== 'admin') throw new CashDrawerRefused('OWNER_ONLY', 'Only the owner can decline a held sale.', 403);
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 5) throw new CashDrawerRefused('REASON_REQUIRED', 'Say why this sale is not posted (reason).', 400);
    if (input.goodsTaken !== 'no') {
      throw new CashDrawerRefused(
        'DECLINE_GOODS_TAKEN',
        input.goodsTaken === 'yes'
          ? 'The goods left the shop, so this sale happened: post it and say where its cash is. Declining would leave the stock too high.'
          : 'Find out first whether the customer took the goods. Only a sale that did not happen can be declined; it stays held meanwhile.',
        409
      );
    }
    if (input.cashKept !== 'no') {
      throw new CashDrawerRefused(
        'DECLINE_CASH_KEPT',
        input.cashKept === 'yes'
          ? 'Its cash is in the shop, so this sale happened: post it and say where the cash is. Declining would leave that cash unexplained.'
          : 'Find out first whether any cash from this sale was kept. Only a sale that did not happen can be declined; it stays held meanwhile.',
        409
      );
    }
    return this.db.transaction(async (client: any) => {
      const h = (await client.query(`SELECT * FROM held_sales WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]))[0];
      if (!h) throw new CashDrawerRefused('NOT_FOUND', 'Held sale not found.', 404);
      if (h.status !== 'held') throw new CashDrawerRefused('ALREADY_RESOLVED', `This held sale was already ${h.status}.`, 409);
      const cash = n(h.cash_amount);
      const overage = await overageAvailable(client, tenantId, h.requested_shift_id);
      // The closed shift counted more cash than expected: that may be this sale's cash. The owner must say it is not.
      if (cash > 0 && overage > 0.005 && input.overageNotThisSale !== true) {
        throw new CashDrawerRefused(
          'DECLINE_OVERAGE_UNEXPLAINED',
          `The shift it was rung in closed PKR ${overage} over. If that is this sale's cash, post it as counted in that overage instead. To decline, confirm the overage is not from this sale.`,
          409
        );
      }
      const resolution = { mode: 'declined', reason, goodsTaken: 'no', cashKept: 'no', overageAtDecline: overage, overageNotThisSale: overage > 0.005 ? true : null };
      await client.query(`UPDATE held_sales SET status = 'declined', resolved_at = NOW(), resolved_by = $1, resolution = $2::jsonb WHERE tenant_id = $3 AND id = $4`, [
        input.actor.id, JSON.stringify(resolution), tenantId, id,
      ]);
      await writeAudit(client, tenantId, {
        entity: 'held_sale', entityId: id, action: 'held_sale_declined', actor: { id: input.actor.id, name: input.actor.name ?? '', role: input.actor.role }, reason,
        before: { status: 'held', saleNumber: h.sale_number }, after: resolution,
      } as any);
      return { heldId: id, status: 'declined' };
    });
  }
}

let instance: HeldSalesService | null = null;
export const getHeldSalesService = () => (instance ??= new HeldSalesService());
export { cashAccountIds };
