import { closingContext } from './closingContext.js';
import {validClosing} from '../shared/validClosing.js';
import { daySales } from './daySales.js';
/**
 * WP-21: Simple's day (Day Summary). A day is one cashier shift on the shop's single counter (`is_day`), so every
 * drawer rule — sales, refunds, khata cash, corrections, held sales, cash expenses — applies to it unchanged, and an
 * upgrade to Network keeps the history as ordinary shifts.
 *
 * Rules (owner brief, 2026-09-28):
 *  - The day never opens by itself: not on start-up, not after a restart, not on the first sale. The owner or a cashier
 *    the owner allowed (`users.day_control`) confirms the opening cash.
 *  - The opening cash is prefilled with the previous close's counted cash, less cash taken out (plus cash put back)
 *    after that close. A different amount needs a reason, and every opening is written to the audit log.
 *  - At most one open day per shop (unique index); an open day's opening amount is never changed by any request.
 *  - A closed day's Z snapshot is final: the day is never reopened, and nothing recorded later changes it.
 *  - After "Close day", the Daily Closing Report print and the backup are separate steps with their own recorded outcome; a failure
 *    is reported as a failure and can be retried, and the day stays closed either way.
 */
import { getDatabaseService } from './databaseService.js';
import { getShiftService, Z_SNAPSHOT_VERSION } from './shiftService.js';
import { writeAudit } from './corrections/audit.js';
import { accountBalance, cashOnHandAccountId, postMove, safeAccountId } from './safeCash.js';
import { tenantTodayYmd } from '../utils/shopTimezone.js';

type Q = { query: (sql: string, params?: any[]) => Promise<any[]> };

export class DayRefused extends Error {
  constructor(public code: string, message: string, public statusCode = 409, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface Actor {
  id: string;
  role: string;
  name?: string;
}

const money = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;
const ymd = (v: unknown): string | null => {
  if (!v) return null;
  if (v instanceof Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
};

/** The day row as the API serves it (no stored snapshot). */
function publicDay(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    businessDate: ymd(row.business_date),
    status: row.status,
    openedBy: row.cashier_id,
    openedByName: row.opened_by_name ?? null,
    openedAt: row.opening_time,
    openingCash: money(row.opening_cash),
    openingSuggested: row.opening_suggested == null ? null : money(row.opening_suggested),
    openingReason: row.opening_reason ?? null,
    closedAt: row.closing_time ?? null,
    closingExpected: row.closing_cash_expected == null ? null : money(row.closing_cash_expected),
    closingCounted: row.closing_cash_actual == null ? null : money(row.closing_cash_actual),
    variance: row.variance_amount == null ? null : money(row.variance_amount),
    varianceReason: row.variance_reason ?? null,
    terminalId: row.terminal_id,
  };
}

/** Backup runner for the step after closing (tests replace it). */
let backupRunner: () => Promise<{ filename: string }> = async () => {
  const { getBackupService } = await import('./backupService.js');
  return getBackupService().createBackup('auto');
};
export function setDayBackupRunner(fn: typeof backupRunner) {
  backupRunner = fn;
}

export class DayService {
  private db = getDatabaseService();

  /** May this user open and close the day? The owner always; a cashier when the owner allowed it. */
  async canControl(q: Q, tenantId: string, actor: Actor): Promise<boolean> {
    if (actor.role === 'admin') return true;
    if (actor.role !== 'pos_cashier') return false;
    const r = (await q.query(`SELECT day_control FROM users WHERE tenant_id = $1 AND id = $2 AND is_active IS NOT FALSE`, [tenantId, actor.id]))[0];
    return !!r?.day_control;
  }

  private async assertControl(q: Q, tenantId: string, actor: Actor, what: string) {
    if (!(await this.canControl(q, tenantId, actor))) {
      throw new DayRefused('DAY_NOT_ALLOWED', `Only the owner, or a cashier the owner allowed, can ${what} the day.`, 403);
    }
  }

  private async dayRow(q: Q, tenantId: string, id: string, lock = false) {
    return (await q.query(
      `SELECT s.*, u.name AS opened_by_name FROM cashier_shifts s LEFT JOIN users u ON u.id = s.cashier_id
       WHERE s.tenant_id = $1 AND s.id = $2 AND s.is_day${lock ? ' FOR UPDATE OF s' : ''}`,
      [tenantId, id]
    ))[0] ?? null;
  }

  private async openDayRow(q: Q, tenantId: string) {
    return (await q.query(
      `SELECT s.*, u.name AS opened_by_name FROM cashier_shifts s LEFT JOIN users u ON u.id = s.cashier_id
       WHERE s.tenant_id = $1 AND s.is_day AND s.status = 'open'`,
      [tenantId]
    ))[0] ?? null;
  }

  /**
   * The suggested opening cash: the counted cash of the last close (a day, or a shift from before WP-21), less cash
   * taken out of the drawer after it, plus cash put back. None for the shop's first day.
   */
  async suggestion(q: Q, tenantId: string) {
    const last = (await q.query(
      `SELECT id, is_day, business_date, closing_time, closing_cash_actual FROM cashier_shifts
       WHERE tenant_id = $1 AND status = 'closed' AND closing_cash_actual IS NOT NULL AND NOT restored_historical ORDER BY closing_time DESC, id DESC LIMIT 1`,
      [tenantId]
    ))[0];
    if (!last) return null;
    const t = (await q.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'out'), 0) AS out_total,
              COALESCE(SUM(amount) FILTER (WHERE direction = 'in'), 0) AS in_total, COUNT(*) AS n
       FROM day_cash_transfers WHERE tenant_id = $1 AND after_shift_id = $2`,
      [tenantId, last.id]
    ))[0];
    // A count corrected after closing (never by reopening the day) replaces the counted amount for the next day.
    const corr = (await q.query(
      `SELECT corrected_counted FROM day_count_corrections WHERE tenant_id = $1 AND shift_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [tenantId, last.id]
    ))[0];
    const counted = money(corr ? corr.corrected_counted : last.closing_cash_actual);
    const out = money(t?.out_total);
    const back = money(t?.in_total);
    return {
      amount: money(counted - out + back),
      fromShiftId: last.id as string,
      fromDate: ymd(last.business_date) ?? ymd(last.closing_time),
      fromIsDay: !!last.is_day,
      counted,
      countCorrected: !!corr,
      takenOut: out,
      putBack: back,
      transfers: Number(t?.n ?? 0),
    };
  }

  /** What Day Summary and the POS need: the open day (or none), the suggestion, and who may act. */
  async current(tenantId: string, actor: Actor) {
    const today = await tenantTodayYmd(tenantId);
    const day = await this.openDayRow(this.db, tenantId);
    const otherOpen = await this.db.query(
      `SELECT s.id, s.opening_time, u.name AS cashier_name FROM cashier_shifts s LEFT JOIN users u ON u.id = s.cashier_id
       WHERE s.tenant_id = $1 AND s.status = 'open' AND NOT s.is_day AND NOT s.restored_historical`,
      [tenantId]
    );
    const d = publicDay(day);
    return {
      today,
      day: d,
      // A day opened on an earlier date and never closed (a missed close): it stays the drawer until it is counted and closed.
      missedClose: !!d && !!d.businessDate && d.businessDate < today,
      suggestion: day ? null : await this.suggestion(this.db, tenantId),
      canControl: await this.canControl(this.db, tenantId, actor),
      openShifts: otherOpen.map((r: any) => ({ id: r.id, openedAt: r.opening_time, cashierName: r.cashier_name })),
    };
  }

  /** Open the day with a confirmed amount. Never changes an open day; a second open is refused with the open one. */
  async open(tenantId: string, actor: Actor, body: { openingCash: unknown; reason?: unknown }) {
    const amount = Number(body.openingCash);
    if (!Number.isFinite(amount) || amount < 0) throw new DayRefused('OPENING_CASH_INVALID', 'Enter the cash in the drawer (0 or more).', 400);
    const opening = money(amount);
    const reason = String(body.reason ?? '').trim();
    try {
      return await this.db.transaction(async (client: any) => {
        // Serialise opening per shop (the unique index is the final guard).
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop-day:' || $1))`, [tenantId]);
        await this.assertControl(client, tenantId, actor, 'open');
        const existing = await this.openDayRow(client, tenantId);
        if (existing) {
          throw new DayRefused('DAY_ALREADY_OPEN', `The day of ${ymd(existing.business_date)} is already open with ${money(existing.opening_cash).toFixed(2)} opening cash; it was not changed.`, 409, { day: publicDay(existing) });
        }
        const shiftOpen = await client.query(`SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open' AND NOT restored_historical`, [tenantId]);
        if (shiftOpen.length) {
          throw new DayRefused('SHIFT_OPEN', 'A shift from before Day Summary is still open. Close it on Shifts first, so the drawer has one owner.', 409);
        }
        const suggestion = await this.suggestion(client, tenantId);
        const differs = suggestion != null && Math.abs(opening - suggestion.amount) >= 0.005;
        if (differs && reason.length < 5) {
          throw new DayRefused('OPENING_REASON_REQUIRED', `The suggested opening cash is ${suggestion!.amount.toFixed(2)}. Say why the drawer has ${opening.toFixed(2)} (at least 5 characters).`, 400, { suggestion });
        }
        const terminal = (await client.query(
          `SELECT id FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY created_at, id LIMIT 1`,
          [tenantId]
        ))[0];
        if (!terminal) throw new DayRefused('NO_COUNTER', 'This shop has no counter yet. Finish the shop set-up first.', 409);
        const today = await tenantTodayYmd(tenantId);
        const row = (await client.query(
          `INSERT INTO cashier_shifts (tenant_id, cashier_id, terminal_id, opening_cash, is_day, business_date, opening_suggested, opening_source_shift_id, opening_reason)
           VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7, $8) RETURNING *`,
          [tenantId, actor.id, terminal.id, opening, today, suggestion?.amount ?? null, suggestion?.fromShiftId ?? null, differs ? reason : reason || null]
        ))[0];
        await writeAudit(client, tenantId, {
          entity: 'day', entityId: row.id, action: 'day_opened',
          actor: { id: actor.id, name: actor.name ?? '', role: actor.role },
          reason: differs ? reason : null,
          before: suggestion ? { suggestedOpeningCash: suggestion.amount, from: suggestion } : { suggestedOpeningCash: null },
          after: { openingCash: opening, businessDate: today, changedFromSuggestion: differs },
        });
        return { day: publicDay({ ...row, opened_by_name: actor.name ?? null }), suggestion };
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        const d = await this.openDayRow(this.db, tenantId);
        throw new DayRefused('DAY_ALREADY_OPEN', 'The day is already open; it was not changed.', 409, { day: publicDay(d) });
      }
      throw e;
    }
  }

  /** Count and close the open day: stores its Z (final). The print and backup steps follow separately. */
  async close(tenantId: string, actor: Actor, body: { dayId?: unknown; countedCash: unknown; varianceReason?: unknown }) {
    await this.assertControl(this.db, tenantId, actor, 'close');
    const counted = Number(body.countedCash);
    if (!Number.isFinite(counted) || counted < 0) throw new DayRefused('COUNTED_CASH_INVALID', 'Enter the cash counted in the drawer (0 or more).', 400);
    const dayId = String(body.dayId ?? '');
    const day = dayId ? await this.dayRow(this.db, tenantId, dayId) : await this.openDayRow(this.db, tenantId);
    if (!day) throw new DayRefused('DAY_NOT_FOUND', 'There is no open day to close.', 404);
    if (day.status !== 'open') {
      throw new DayRefused('DAY_ALREADY_CLOSED', `The day of ${ymd(day.business_date)} is already closed; its Daily Closing Report is final.`, 409, { day: publicDay(day) });
    }
    try {
      await getShiftService().closeShift(tenantId, day.id, {
        closingCashActual: money(counted),
        varianceReason: String(body.varianceReason ?? '').trim() || undefined,
      });
    } catch (e: any) {
      if (/already closed/i.test(String(e?.message))) {
        throw new DayRefused('DAY_ALREADY_CLOSED', 'The day is already closed; its Daily Closing Report is final.', 409, { day: publicDay(await this.dayRow(this.db, tenantId, day.id)) });
      }
      if (/Variance reason/i.test(String(e?.message))) throw new DayRefused('VARIANCE_REASON_REQUIRED', 'The count differs from the expected cash. Say why (shortage or excess).', 400);
      throw e;
    }
    const closed = await this.dayRow(this.db, tenantId, day.id);
    await writeAudit(this.db, tenantId, {
      entity: 'day', entityId: day.id, action: 'day_closed', actor: { id: actor.id, name: actor.name ?? '', role: actor.role },
      reason: closed.variance_reason ?? null,
      after: { expected: money(closed.closing_cash_expected), counted: money(closed.closing_cash_actual), variance: money(closed.variance_amount) },
    });
    return { day: publicDay(closed), z: await this.z(tenantId, day.id) };
  }

  /** The stored Z of a closed day, exactly as saved at close. */
  async z(tenantId: string, dayId: string) {
    const row = (await this.db.query(`SELECT z_snapshot, z_snapshot_version, opening_cash,closing_cash_expected,closing_cash_actual,variance_amount FROM cashier_shifts WHERE tenant_id = $1 AND id = $2 AND is_day`, [tenantId, dayId]))[0];
    if (!row?.z_snapshot) return null;
    const snap = typeof row.z_snapshot === 'string' ? JSON.parse(row.z_snapshot) : row.z_snapshot;
    if(!validClosing(snap,row))throw Object.assign(Error("Saved closing is incomplete."),{statusCode:409,code:"INCOMPLETE_CLOSING"});
    return { version: row.z_snapshot_version ?? Z_SNAPSHOT_VERSION, ...snap };
  }

  /** Record what happened to the Daily Closing Report print (the app prints; the server keeps the outcome). */
  async recordPrint(tenantId: string, actor: Actor, dayId: string, body: { ok: unknown; detail?: unknown }) {
    const day = await this.dayRow(this.db, tenantId, dayId);
    if (!day) throw new DayRefused('DAY_NOT_FOUND', 'Day not found.', 404);
    if (day.status !== 'closed') throw new DayRefused('DAY_NOT_CLOSED', 'The day is not closed yet.', 409);
    if (typeof body.ok !== 'boolean') throw new DayRefused('STEP_OUTCOME_REQUIRED', 'Say whether the Daily Closing Report printed.', 400);
    return this.recordStep(tenantId, dayId, 'print', body.ok, String(body.detail ?? '').slice(0, 500) || null, actor.id);
  }

  /** Run the backup after closing and record its outcome; a failure is returned as a failure, never as done. */
  async runBackup(tenantId: string, actor: Actor, dayId: string) {
    await this.assertControl(this.db, tenantId, actor, 'close');
    const day = await this.dayRow(this.db, tenantId, dayId);
    if (!day) throw new DayRefused('DAY_NOT_FOUND', 'Day not found.', 404);
    if (day.status !== 'closed') throw new DayRefused('DAY_NOT_CLOSED', 'The day is not closed yet.', 409);
    try {
      const b = await backupRunner();
      return this.recordStep(tenantId, dayId, 'backup', true, b.filename, actor.id);
    } catch (e: any) {
      return this.recordStep(tenantId, dayId, 'backup', false, String(e?.message || 'The backup failed.').slice(0, 500), actor.id);
    }
  }

  private async recordStep(tenantId: string, dayId: string, step: 'print' | 'backup', ok: boolean, detail: string | null, userId: string) {
    await this.db.query(
      `INSERT INTO day_close_steps (tenant_id, shift_id, step, ok, detail, recorded_by) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, dayId, step, ok, detail, userId]
    );
    return { step, ok, detail, steps: await this.steps(this.db, tenantId, dayId) };
  }

  /** The latest outcome of each step after close (null = not attempted). */
  async steps(q: Q, tenantId: string, dayId: string) {
    const rows = await q.query(
      `SELECT DISTINCT ON (step) step, ok, detail, created_at FROM day_close_steps WHERE tenant_id = $1 AND shift_id = $2 ORDER BY step, created_at DESC`,
      [tenantId, dayId]
    );
    const pick = (s: string) => {
      const r = rows.find((x: any) => x.step === s);
      return r ? { ok: !!r.ok, detail: r.detail ?? null, at: r.created_at } : null;
    };
    return { print: pick('print'), backup: pick('backup') };
  }

  /**
   * Cash moved after the day closed and before the next opens (owner only, with a note). Owner decision WP-21-D5:
   * each move posts its own journal —
   *  - to_safe (drawer → safe): Dr Cash in Safe / Cr Cash on Hand;
   *  - from_safe (safe → drawer): Dr Cash on Hand / Cr Cash in Safe;
   *  - deposit (to a bank or wallet account, from the drawer or the safe): Dr the bank / Cr Cash on Hand or Cash in Safe.
   * Nothing more than the drawer (the next opening suggestion) or the safe (its ledger balance) holds can leave it.
   * The closed day's Z is not touched; the move is listed under "Changes after closing" and the next opening
   * suggestion accounts for drawer moves. The older body `{ direction: 'out' | 'in' }` means to_safe / from_safe.
   */
  async transfer(
    tenantId: string,
    actor: Actor,
    body: { amount: unknown; kind?: unknown; direction?: unknown; from?: unknown; bankAccountId?: unknown; note?: unknown }
  ) {
    if (actor.role !== 'admin') throw new DayRefused('TRANSFER_OWNER_ONLY', 'Only the owner records cash moved after the day closed.', 403);
    const amount = money(body.amount);
    if (!(amount > 0)) throw new DayRefused('TRANSFER_AMOUNT_INVALID', 'Enter an amount above 0.', 400);
    const kind = body.kind === 'deposit' || body.kind === 'from_safe' || body.kind === 'to_safe'
      ? (body.kind as 'to_safe' | 'from_safe' | 'deposit')
      : body.direction === 'in' ? 'from_safe' : 'to_safe';
    const source: 'drawer' | 'safe' = kind === 'to_safe' ? 'drawer' : kind === 'from_safe' ? 'safe' : body.from === 'safe' ? 'safe' : 'drawer';
    const direction = source === 'drawer' ? 'out' : kind === 'from_safe' ? 'in' : 'none';
    const note = String(body.note ?? '').trim();
    if (note.length < 5) throw new DayRefused('TRANSFER_NOTE_REQUIRED', 'Say where the cash went or came from (note, at least 5 characters).', 400);
    return this.db.transaction(async (client: any) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop-day:' || $1))`, [tenantId]);
      const open = await this.openDayRow(client, tenantId);
      if (open) {
        throw new DayRefused('DAY_IS_OPEN', 'The day is open: cash taken out now is a cash-out (expense) or goes to the safe with a note, and it shows in today\'s drawer.', 409);
      }
      const last = (await client.query(
        `SELECT id, business_date, closing_cash_actual FROM cashier_shifts WHERE tenant_id = $1 AND status = 'closed' AND closing_cash_actual IS NOT NULL ORDER BY closing_time DESC, id DESC LIMIT 1`,
        [tenantId]
      ))[0];
      if (!last) throw new DayRefused('NO_CLOSED_DAY', 'No day has been closed yet.', 409);
      const cashAcc = await cashOnHandAccountId(client, tenantId);
      const safeAcc = await safeAccountId(client, tenantId);
      const before = await this.suggestion(client, tenantId);
      const safeBefore = await accountBalance(client, tenantId, safeAcc);
      if (source === 'drawer' && before && amount > before.amount + 0.005) {
        throw new DayRefused('TRANSFER_EXCEEDS_DRAWER', `The drawer should hold ${before.amount.toFixed(2)} after the last close; ${amount.toFixed(2)} cannot come out of it.`, 409);
      }
      if (source === 'safe' && amount > safeBefore + 0.005) {
        throw new DayRefused('TRANSFER_EXCEEDS_SAFE', `The safe holds ${safeBefore.toFixed(2)} in the books; ${amount.toFixed(2)} cannot come out of it.`, 409);
      }
      let bank: { id: string; name: string; chart_account_id: string } | null = null;
      if (kind === 'deposit') {
        bank = (await client.query(
          `SELECT id, name, chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND id = $2 AND account_type <> 'Cash' AND chart_account_id IS NOT NULL`,
          [tenantId, String(body.bankAccountId ?? '')]
        ))[0] ?? null;
        if (!bank) throw new DayRefused('DEPOSIT_BANK_REQUIRED', 'Choose the bank or wallet account the cash was deposited into.', 400);
      }
      const from = source === 'safe' ? safeAcc : cashAcc;
      const [dr, cr] = kind === 'to_safe' ? [safeAcc, cashAcc] : kind === 'from_safe' ? [cashAcc, safeAcc] : [bank!.chart_account_id, from];
      const what = kind === 'to_safe' ? 'drawer → safe' : kind === 'from_safe' ? 'safe → drawer' : `deposit from the ${source} into ${bank!.name}`;
      const row = (await client.query(
        `INSERT INTO day_cash_transfers (tenant_id, after_shift_id, direction, amount, note, recorded_by, kind, source, bank_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [tenantId, last.id, direction, amount, note, actor.id, kind, source, bank?.id ?? null]
      ))[0];
      const journalId = await postMove(client, tenantId, {
        dr, cr, amount, reference: `Day-${ymd(last.business_date)}-move`, sourceModule: 'DayCashMove', sourceId: row.id,
        description: `After the day of ${ymd(last.business_date)} closed: ${what} (${note})`,
      });
      await client.query(`UPDATE day_cash_transfers SET journal_entry_id = $1 WHERE id = $2`, [journalId, row.id]);
      const after = await this.suggestion(client, tenantId);
      const safeAfter = await accountBalance(client, tenantId, safeAcc);
      await writeAudit(client, tenantId, {
        entity: 'day', entityId: last.id,
        action: kind === 'to_safe' ? 'cash_taken_out_after_close' : kind === 'from_safe' ? 'cash_put_back_after_close' : 'cash_deposited_after_close',
        actor: { id: actor.id, name: actor.name ?? '', role: actor.role }, reason: note,
        before: { suggestedOpeningCash: before?.amount ?? null, cashInSafe: safeBefore },
        after: { amount, kind, source, bankAccountId: bank?.id ?? null, journalEntryId: journalId, suggestedOpeningCash: after?.amount ?? null, cashInSafe: safeAfter },
      });
      return {
        transfer: { id: row.id, kind, source, direction, amount, note, bankAccountId: bank?.id ?? null, journalEntryId: journalId, afterDayId: last.id },
        suggestion: after,
        safe: { before: safeBefore, after: safeAfter },
      };
    });
  }

  /** Cash in Safe from the ledger (WP-21-D5), for Day Summary. */
  async safeBalance(tenantId: string): Promise<number> {
    return this.db.transaction(async (client: any) => accountBalance(client, tenantId, await safeAccountId(client, tenantId)));
  }

  /**
   * Correct a closed day's drawer count (owner only, with a reason). The day stays closed and its Daily Closing Report unchanged;
   * the correction is its own record and journal: more cash than recorded → Dr Cash on Hand / Cr Cash Overage Income;
   * less → Dr Cash Shortage Expense / Cr Cash on Hand (the drawer's stored balance follows). The next opening
   * suggestion uses the corrected count.
   */
  async correctCount(tenantId: string, actor: Actor, dayId: string, body: { countedCash: unknown; reason?: unknown }) {
    if (actor.role !== 'admin') throw new DayRefused('COUNT_CORRECTION_OWNER_ONLY', 'Only the owner corrects a closed day\'s count.', 403);
    const counted = Number(body.countedCash);
    if (!Number.isFinite(counted) || counted < 0) throw new DayRefused('COUNTED_CASH_INVALID', 'Enter the correct counted cash (0 or more).', 400);
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 5) throw new DayRefused('COUNT_REASON_REQUIRED', 'Say why the count was wrong (at least 5 characters).', 400);
    const { getAccountingService } = await import('./accountingService.js');
    const { COA } = await import('../constants/accountCodes.js');
    return this.db.transaction(async (client: any) => {
      const day = await this.dayRow(client, tenantId, dayId, true);
      if (!day) throw new DayRefused('DAY_NOT_FOUND', 'Day not found.', 404);
      if (day.status !== 'closed') throw new DayRefused('DAY_NOT_CLOSED', 'The day is still open: count it when you close it.', 409);
      const prev = (await client.query(
        `SELECT corrected_counted FROM day_count_corrections WHERE tenant_id = $1 AND shift_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [tenantId, dayId]
      ))[0];
      const previous = money(prev ? prev.corrected_counted : day.closing_cash_actual);
      const corrected = money(counted);
      const diff = money(corrected - previous);
      if (Math.abs(diff) < 0.005) throw new DayRefused('COUNT_UNCHANGED', `The count is already ${previous.toFixed(2)}.`, 400);
      const accounting = getAccountingService();
      const cash = await accounting.getOrCreateAccountByCode(tenantId, COA.CASH_ON_HAND, 'Cash on Hand', 'Asset', client);
      const other = diff > 0
        ? await accounting.getOrCreateAccountByCode(tenantId, COA.CASH_OVERAGE_INCOME, 'Cash Overage Income', 'Income', client)
        : await accounting.getOrCreateAccountByCode(tenantId, COA.CASH_SHORTAGE_EXPENSE, 'Cash Shortage Expense', 'Expense', client);
      const j = (await client.query(
        `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
         VALUES ($1, NOW(), $2, $3, 'DayCountCorrection', $4, 'Posted') RETURNING id`,
        [tenantId, `Day-${ymd(day.business_date)}-count`, `Count of the day of ${ymd(day.business_date)} corrected ${previous.toFixed(2)} → ${corrected.toFixed(2)}: ${reason}`, dayId]
      ))[0].id;
      const amt = Math.abs(diff);
      const [dr, cr] = diff > 0 ? [cash, other] : [other, cash];
      await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)`, [tenantId, j, dr, amt]);
      await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)`, [tenantId, j, cr, amt]);
      await accounting.moveLinkedBankBalance(tenantId, cash, diff, client);
      const row = (await client.query(
        `INSERT INTO day_count_corrections (tenant_id, shift_id, previous_counted, corrected_counted, difference, reason, journal_entry_id, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [tenantId, dayId, previous, corrected, diff, reason, j, actor.id]
      ))[0];
      await writeAudit(client, tenantId, {
        entity: 'day', entityId: dayId, action: 'day_count_corrected', actor: { id: actor.id, name: actor.name ?? '', role: actor.role }, reason,
        before: { counted: previous }, after: { counted: corrected, difference: diff, journalEntryId: j },
      });
      return { correction: { id: row.id, previous, corrected, difference: diff, reason, journalEntryId: j }, suggestion: await this.suggestion(client, tenantId) };
    });
  }

  /** What changed a closed day after it closed, without changing its Z: count corrections and later corrections of its sales and returns. */
  async afterClose(tenantId: string, dayId: string) {
    const counts = await this.db.query(
      `SELECT c.id, c.previous_counted, c.corrected_counted, c.difference, c.reason, c.created_at, u.name AS by_name
       FROM day_count_corrections c LEFT JOIN users u ON u.id = c.recorded_by WHERE c.tenant_id = $1 AND c.shift_id = $2 ORDER BY c.created_at`,
      [tenantId, dayId]
    );
    const later = await getShiftService().getCorrectionsSince(tenantId, dayId);
    return {
      countCorrections: counts.map((c: any) => ({ id: c.id, previous: money(c.previous_counted), corrected: money(c.corrected_counted), difference: money(c.difference), reason: c.reason, at: c.created_at, by: c.by_name ?? null })),
      corrections: later.corrections,
    };
  }

  /** Day Summary for one shop-local date: the day(s) opened that date with their figures (live while open, Z once closed). */
  async summary(tenantId: string, date?: string) {
    const today = await tenantTodayYmd(tenantId);
    const on = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : today;
    const rows = await this.db.query(
      `SELECT s.*, u.name AS opened_by_name FROM cashier_shifts s LEFT JOIN users u ON u.id = s.cashier_id AND u.tenant_id=s.tenant_id
       WHERE s.tenant_id = $1 AND s.is_day AND s.business_date = $2::date ORDER BY s.opening_time`,
      [tenantId, on]
    );
    const shifts = getShiftService();
    const days = [];
    for (const r of rows) {
      if(r.status==='closed' && !validClosing(r.z_snapshot,r)){
        days.push({day:publicDay(r),stats:null,breakdownUnavailable:true,topItems:[],cashOut:[],transfersAfterClose:[],
          steps:await this.steps(this.db,tenantId,r.id)});
        continue;
      }
      const stats = await shifts.getShiftStats(tenantId, r.id);
      const top = await this.db.query(
        `SELECT COALESCE(p.name, si.product_id) AS name, SUM(si.quantity) AS qty, SUM(si.subtotal) AS amount
         FROM shop_sale_items si JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
         LEFT JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
         WHERE si.tenant_id = $1 AND s.shift_id = $2 AND s.status IN ('Completed', 'Refunded') AND s.correction_status IS DISTINCT FROM 'reversal'
         GROUP BY 1 ORDER BY SUM(si.subtotal) DESC LIMIT 5`,
        [tenantId, r.id]
      );
      const cashOut = await this.db.query(
        `SELECT se.amount, se.description, se.recorded_at, e.reference_number FROM shift_expenses se
         LEFT JOIN expenses e ON e.id = se.expense_id AND e.tenant_id = se.tenant_id
         WHERE se.tenant_id = $1 AND se.shift_id = $2 ORDER BY se.recorded_at`,
        [tenantId, r.id]
      );
      const khataGiven = await this.db.query(
        `SELECT COUNT(DISTINCT customer_id) AS customers FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit' AND order_id IN (SELECT id FROM shop_sales WHERE tenant_id = $1 AND shift_id = $2)`,
        [tenantId, r.id]
      );
      const khataPayments = await this.db.query(
        `SELECT COUNT(*) AS n FROM khata_ledger WHERE tenant_id = $1 AND shift_id = $2 AND type = 'credit' AND cash_source = 'drawer'`,
        [tenantId, r.id]
      );
      const transfers = r.status === 'closed'
        ? await this.db.query(`SELECT t.id, t.direction, t.amount, t.note, t.created_at, t.kind, t.source, t.journal_entry_id, b.name AS bank_name FROM day_cash_transfers t LEFT JOIN shop_bank_accounts b ON b.id = t.bank_account_id WHERE t.tenant_id = $1 AND t.after_shift_id = $2 ORDER BY t.created_at`, [tenantId, r.id])
        : [];
      days.push({
        day: {...publicDay(r)!, ...await closingContext(tenantId,r.id,stats)},
        stats,
        topItems: stats.salesScope?.top ?? top.map((t: any) => ({ name: t.name, qty: Number(t.qty), amount: money(t.amount) })),
        cashOut: cashOut.map((c: any) => ({ amount: money(c.amount), description: c.description, at: c.recorded_at, reference: c.reference_number })),
        khataCustomers: khataGiven[0]?.customers == null ? null : Number(khataGiven[0].customers),
        khataPayments: khataPayments[0]?.n == null ? null : Number(khataPayments[0].n),
        steps: r.status === 'closed' ? await this.steps(this.db, tenantId, r.id) : null,
        transfersAfterClose: transfers.map((t: any) => ({ id: t.id, direction: t.direction, kind: t.kind ?? (t.direction === 'in' ? 'from_safe' : 'to_safe'), source: t.source ?? null, bankName: t.bank_name ?? null, journalEntryId: t.journal_entry_id ?? null, amount: money(t.amount), note: t.note, at: t.created_at })),
        afterClose: r.status === 'closed' ? await this.afterClose(tenantId, r.id) : null,
      });
    }
    // Reconcile unsnapshotted invoices separately. Never rewrite a finalized day or allocate to a cashier.
    let unreported;
    if (rows.length && rows.every((r:any)=>r.status==='closed') && process.env.MYSHOP_MODE==='simple' &&
        process.env.MYSHOP_HYBRID_ENABLED==='true' &&
        (await this.db.query("SELECT to_regclass('hybrid.receipts') IS NOT NULL AS installed"))[0]?.installed) {
      const scope=await daySales(this.db,tenantId,rows[0].id,0,0,0,true);
      if(scope.count) unreported={count:scope.count,total:scope.total};
    }
    return { date: on, today, days, unreported, cashInSafe: await this.safeBalance(tenantId) };
  }
}

let instance: DayService | null = null;
export function getDayService(): DayService {
  if (!instance) instance = new DayService();
  return instance;
}
