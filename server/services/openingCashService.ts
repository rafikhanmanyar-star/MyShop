/**
 * Opening cash in the books (owner direction, 2026-09-29). The counted float of each day is NOT journaled — a day's
 * opening count only checks the drawer. The books get the shop's cash once, by one of two owner actions:
 *
 *  1. **Opening balance (a new shop).** Allowed once, and only while nothing has been posted to the drawer's cash
 *     accounts or Cash in Safe. Dr Cash on Hand (drawer) / Dr Cash in Safe, Cr Opening Balance Equity (31005).
 *
 *  2. **Cash reconciliation (an existing shop).** The owner counts the drawer and the safe; `preview` shows, per
 *     account, the books now, the count, the difference, the offsetting account and the journal lines it would post,
 *     plus the last close's figures as a reference. Nothing is posted until the owner confirms that exact preview
 *     (`previewHash`) with a reason; a preview made stale by any later cash posting is refused. Offset: Opening Balance
 *     Equity (default, balance sheet only), or Cash Overage Income / Cash Shortage Expense if the owner chooses the
 *     difference to count in profit. Refused while a drawer is open (the count would not be final).
 *
 * Neither action changes a closed Z-slip, a shift, a sale or any earlier journal: each posts its own new journal.
 * Nothing here runs by itself — no migration or start-up step posts cash for any shop.
 */
import { createHash } from 'node:crypto';
import { COA } from '../constants/accountCodes.js';
import { getAccountingService } from './accountingService.js';
import { cashAccountIds } from './cashDrawer.js';
import { writeAudit } from './corrections/audit.js';
import { getDatabaseService } from './databaseService.js';
import { accountBalance, cashOnHandAccountId, safeAccountId } from './safeCash.js';
import { readEdition } from '../config/edition.js';

/**
 * Backup taken before a cash reconciliation posts (owner decision 2026-09-29: only after a counted, owner-confirmed
 * preview and a backup). Simple / Network: a whole-database backup on this PC; tests replace it.
 */
let reconciliationBackup: () => Promise<{ filename: string }> = async () => {
  const { getBackupService } = await import('./backupService.js');
  return getBackupService().createBackup('manual');
};
export function setReconciliationBackupRunner(fn: typeof reconciliationBackup) {
  reconciliationBackup = fn;
}

export class OpeningCashRefused extends Error {
  constructor(public code: string, message: string, public statusCode = 409, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface CashActor {
  id: string;
  role: string;
  name?: string;
}

export type ReconciliationOffset = 'opening_equity' | 'over_short';

const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

function amountOf(v: unknown, label: string): number {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new OpeningCashRefused('CASH_AMOUNT_INVALID', `${label} must be 0 or more.`, 400);
  return money(n);
}

function ownerOnly(actor: CashActor) {
  if (actor.role !== 'admin') throw new OpeningCashRefused('CASH_OWNER_ONLY', 'Only the owner records opening cash or reconciles cash with the books.', 403);
}

interface Line { accountId: string; code: string; name: string; debit: number; credit: number }

export class OpeningCashService {
  private get db() {
    return getDatabaseService();
  }

  /** The drawer's cash accounts (Cash on Hand and any shop cash account's chart account) and Cash in Safe. */
  private async accounts(tx: any, tenantId: string) {
    const cashOnHand = await cashOnHandAccountId(tx, tenantId);
    const safe = await safeAccountId(tx, tenantId);
    const ids = new Set<string>([cashOnHand, ...(await cashAccountIds(tx, tenantId)).chartIds]);
    ids.delete(safe);
    const rows = await tx.query(`SELECT id, code, name FROM accounts WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, [...ids, safe]]);
    const meta = new Map<string, { code: string; name: string }>(rows.map((r: any) => [String(r.id), { code: String(r.code ?? ''), name: String(r.name ?? '') }]));
    const drawer: { accountId: string; code: string; name: string; balance: number }[] = [];
    for (const id of ids) drawer.push({ accountId: id, ...(meta.get(id) ?? { code: '', name: '' }), balance: await accountBalance(tx, tenantId, id) });
    drawer.sort((a, b) => a.code.localeCompare(b.code));
    return {
      cashOnHand,
      drawer,
      safe: { accountId: safe, ...(meta.get(safe) ?? { code: COA.CASH_IN_SAFE, name: 'Cash in Safe' }), balance: await accountBalance(tx, tenantId, safe) },
    };
  }

  /** Ledger lines posted to any of the shop's cash accounts (drawer or safe). */
  private async cashLineCount(tx: any, tenantId: string, ids: string[]) {
    const r = await tx.query(`SELECT COUNT(*) AS n, MAX(created_at) AS last FROM ledger_entries WHERE tenant_id = $1 AND account_id = ANY($2::text[])`, [tenantId, ids]);
    return { n: Number(r[0]?.n ?? 0), last: r[0]?.last ? new Date(r[0].last).toISOString() : null };
  }

  private async lastClose(tx: any, tenantId: string) {
    // Each counter's latest closed shift (Simple has one: the day). Transfers after a day's close are shown too.
    const rows = await tx.query(
      `SELECT DISTINCT ON (COALESCE(terminal_id, '')) id, terminal_id, is_day, business_date, closing_time, closing_cash_actual
       FROM cashier_shifts WHERE tenant_id = $1 AND status = 'closed' AND closing_cash_actual IS NOT NULL AND NOT restored_historical
       ORDER BY COALESCE(terminal_id, ''), closing_time DESC, id DESC`,
      [tenantId]
    );
    const out = [];
    for (const r of rows) {
      const corr = (await tx.query(`SELECT corrected_counted FROM day_count_corrections WHERE tenant_id = $1 AND shift_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`, [tenantId, r.id]))[0];
      const t = (await tx.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'out'), 0) AS o, COALESCE(SUM(amount) FILTER (WHERE direction = 'in'), 0) AS i FROM day_cash_transfers WHERE tenant_id = $1 AND after_shift_id = $2`,
        [tenantId, r.id]
      ))[0];
      const counted = money(corr ? corr.corrected_counted : r.closing_cash_actual);
      out.push({ shiftId: String(r.id), terminalId: r.terminal_id ?? null, closedAt: r.closing_time, counted, countCorrected: !!corr, takenOut: money(t?.o), putBack: money(t?.i), leftInDrawer: money(counted - Number(t?.o ?? 0) + Number(t?.i ?? 0)) });
    }
    return out;
  }

  private async openDrawers(tx: any, tenantId: string) {
    return Number((await tx.query(`SELECT COUNT(*) AS n FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open' AND NOT restored_historical`, [tenantId]))[0]?.n ?? 0);
  }

  private async postJournal(tx: any, tenantId: string, j: { reference: string; description: string; sourceModule: string; sourceId: string; lines: Line[] }) {
    const id = (await tx.query(
      `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status) VALUES ($1, NOW(), $2, $3, $4, $5, 'Posted') RETURNING id`,
      [tenantId, j.reference, j.description, j.sourceModule, j.sourceId]
    ))[0].id;
    const accounting = getAccountingService();
    for (const l of j.lines) {
      await tx.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, $5)`, [tenantId, id, l.accountId, l.debit, l.credit]);
      await accounting.moveLinkedBankBalance(tenantId, l.accountId, money(l.debit - l.credit), tx);
    }
    await tx.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
    return String(id);
  }

  private async named(tx: any, tenantId: string, code: string, name: string, type: 'Asset' | 'Equity' | 'Income' | 'Expense') {
    const id = await getAccountingService().getOrCreateAccountByCode(tenantId, code, name, type, tx);
    return { accountId: id, code, name };
  }

  // ---------------------------------------------------------------- 1. opening balance (a new shop)

  /** Whether the one-time opening balance is still available, and why not. */
  async status(tenantId: string) {
    return this.db.transaction(async (tx: any) => {
      const a = await this.accounts(tx, tenantId);
      const recorded = (await tx.query(`SELECT * FROM cash_opening_balances WHERE tenant_id = $1`, [tenantId]))[0];
      const posted = await this.cashLineCount(tx, tenantId, [...a.drawer.map((d) => d.accountId), a.safe.accountId]);
      const traded = Number((await tx.query(`SELECT (SELECT COUNT(*) FROM shop_sales WHERE tenant_id = $1) + (SELECT COUNT(*) FROM mobile_orders WHERE tenant_id = $1) AS n`, [tenantId]))[0]?.n ?? 0) > 0;
      const recs = await tx.query(
        `SELECT r.id, r.counted_drawer, r.counted_safe, r.books_drawer, r.books_safe, r.drawer_difference, r.safe_difference, r.reason, r.journal_entry_id, r.created_at, u.name AS by_name
         FROM cash_reconciliations r LEFT JOIN users u ON u.id = r.recorded_by WHERE r.tenant_id = $1 ORDER BY r.created_at DESC LIMIT 20`,
        [tenantId]
      );
      return {
        openingBalance: recorded
          ? { recorded: true, drawer: money(recorded.drawer_amount), safe: money(recorded.safe_amount), note: recorded.note, journalEntryId: recorded.journal_entry_id, at: recorded.created_at }
          : { recorded: false },
        openingBalanceAvailable: !recorded && posted.n === 0 && !traded,
        cashLinesPosted: posted.n,
        books: { drawer: a.drawer, safe: a.safe },
        reconciliations: recs.map((r: any) => ({
          id: r.id, countedDrawer: money(r.counted_drawer), countedSafe: money(r.counted_safe), booksDrawer: money(r.books_drawer), booksSafe: money(r.books_safe),
          drawerDifference: money(r.drawer_difference), safeDifference: money(r.safe_difference), reason: r.reason, journalEntryId: r.journal_entry_id, at: r.created_at, by: r.by_name ?? null,
        })),
      };
    });
  }

  async recordOpeningBalance(tenantId: string, actor: CashActor, body: { drawer?: unknown; safe?: unknown; note?: unknown }) {
    ownerOnly(actor);
    const drawer = amountOf(body.drawer, 'Cash in the drawer');
    const safe = amountOf(body.safe, 'Cash in the safe');
    if (drawer + safe <= 0) throw new OpeningCashRefused('CASH_AMOUNT_INVALID', 'Enter the cash the shop starts with (drawer, safe or both).', 400);
    const note = String(body.note ?? '').trim().slice(0, 300) || null;
    return this.db.transaction(async (tx: any) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('cash_opening:' || $1))`, [tenantId]);
      if ((await tx.query(`SELECT 1 FROM cash_opening_balances WHERE tenant_id = $1`, [tenantId])).length) {
        throw new OpeningCashRefused('OPENING_BALANCE_RECORDED', 'The opening cash balance has already been recorded. To bring the books to a new count, use Reconcile cash.');
      }
      const a = await this.accounts(tx, tenantId);
      const posted = await this.cashLineCount(tx, tenantId, [...a.drawer.map((d) => d.accountId), a.safe.accountId]);
      // Owner decision 2026-09-29: the opening balance is for a new, empty shop — nothing sold yet either.
      const traded = await tx.query(
        `SELECT (SELECT COUNT(*) FROM shop_sales WHERE tenant_id = $1) + (SELECT COUNT(*) FROM mobile_orders WHERE tenant_id = $1) AS n`,
        [tenantId]
      );
      if (Number(traded[0]?.n ?? 0) > 0) {
        throw new OpeningCashRefused('SHOP_NOT_EMPTY', 'This shop has already sold, so it is not a new, empty shop. Use Reconcile cash to bring the books to your count.', 409);
      }
      if (posted.n > 0) {
        throw new OpeningCashRefused('CASH_ALREADY_POSTED', 'Cash has already been recorded in the books for this shop, so an opening balance would count it twice. Use Reconcile cash instead.', 409, { cashLinesPosted: posted.n });
      }
      const coh = a.drawer.find((d) => d.accountId === a.cashOnHand)!;
      const equity = await this.named(tx, tenantId, COA.OPENING_BALANCE_EQUITY, 'Opening Balance Equity', 'Equity');
      const lines: Line[] = [];
      if (drawer > 0) lines.push({ accountId: coh.accountId, code: coh.code, name: coh.name, debit: drawer, credit: 0 });
      if (safe > 0) lines.push({ accountId: a.safe.accountId, code: a.safe.code, name: a.safe.name, debit: safe, credit: 0 });
      lines.push({ ...equity, debit: 0, credit: money(drawer + safe) });
      const row = (await tx.query(
        `INSERT INTO cash_opening_balances (tenant_id, drawer_amount, safe_amount, note, recorded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [tenantId, drawer, safe, note, actor.id]
      ))[0];
      const j = await this.postJournal(tx, tenantId, { reference: 'CASH-OPENING', description: `Opening cash: drawer ${drawer.toFixed(2)}, safe ${safe.toFixed(2)}${note ? ` — ${note}` : ''}`, sourceModule: 'CashOpening', sourceId: row.id, lines });
      await tx.query(`UPDATE cash_opening_balances SET journal_entry_id = $1 WHERE id = $2`, [j, row.id]);
      await writeAudit(tx, tenantId, {
        entity: 'cash', entityId: row.id, action: 'cash_opening_balance_recorded', actor: { id: actor.id, name: actor.name ?? '', role: actor.role }, reason: note,
        before: { drawer: coh.balance, safe: a.safe.balance }, after: { drawer, safe, journalEntryId: j, offset: COA.OPENING_BALANCE_EQUITY },
      });
      return { openingBalance: { id: row.id, drawer, safe, note, journalEntryId: j }, lines, before: { drawer: coh.balance, safe: a.safe.balance }, after: { drawer, safe } };
    });
  }

  // ---------------------------------------------------------------- 2. cash reconciliation (an existing shop)

  private async buildPreview(tx: any, tenantId: string, body: { countedDrawer?: unknown; countedSafe?: unknown; offset?: unknown }) {
    const countedDrawer = amountOf(body.countedDrawer, 'Counted cash in the drawer');
    const countedSafe = amountOf(body.countedSafe, 'Counted cash in the safe');
    const offset: ReconciliationOffset = body.offset === 'over_short' ? 'over_short' : 'opening_equity';
    const a = await this.accounts(tx, tenantId);
    const posted = await this.cashLineCount(tx, tenantId, [...a.drawer.map((d) => d.accountId), a.safe.accountId]);
    const booksDrawer = money(a.drawer.reduce((s, d) => s + d.balance, 0));
    const drawerDiff = money(countedDrawer - booksDrawer);
    const safeDiff = money(countedSafe - a.safe.balance);
    const coh = a.drawer.find((d) => d.accountId === a.cashOnHand)!;
    const lines: Line[] = [];
    const offsetLines: Line[] = [];
    const addOffset = async (diff: number) => {
      if (Math.abs(diff) < 0.005) return;
      const acc = offset === 'opening_equity'
        ? await this.named(tx, tenantId, COA.OPENING_BALANCE_EQUITY, 'Opening Balance Equity', 'Equity')
        : diff > 0
          ? await this.named(tx, tenantId, COA.CASH_OVERAGE_INCOME, 'Cash Overage Income', 'Income')
          : await this.named(tx, tenantId, COA.CASH_SHORTAGE_EXPENSE, 'Cash Shortage Expense', 'Expense');
      const same = offsetLines.find((l) => l.accountId === acc.accountId);
      const dr = diff < 0 ? -diff : 0;
      const cr = diff > 0 ? diff : 0;
      if (same) { same.debit = money(same.debit + dr); same.credit = money(same.credit + cr); } else offsetLines.push({ ...acc, debit: dr, credit: cr });
    };
    // The drawer's difference is posted to Cash on Hand (the drawer's account); other drawer cash accounts stay.
    if (Math.abs(drawerDiff) >= 0.005) lines.push({ accountId: coh.accountId, code: coh.code, name: coh.name, debit: Math.max(drawerDiff, 0), credit: Math.max(-drawerDiff, 0) });
    if (Math.abs(safeDiff) >= 0.005) lines.push({ accountId: a.safe.accountId, code: a.safe.code, name: a.safe.name, debit: Math.max(safeDiff, 0), credit: Math.max(-safeDiff, 0) });
    await addOffset(drawerDiff);
    await addOffset(safeDiff);
    for (const l of offsetLines) {
      // Net a debit and a credit on one offset account (drawer over, safe short) to one line.
      const net = money(l.debit - l.credit);
      l.debit = Math.max(net, 0);
      l.credit = Math.max(-net, 0);
      if (Math.abs(net) >= 0.005) lines.push(l);
    }
    const lastClose = await this.lastClose(tx, tenantId);
    const preview = {
      counted: { drawer: countedDrawer, safe: countedSafe },
      books: { drawer: booksDrawer, drawerAccounts: a.drawer, safe: a.safe.balance },
      difference: { drawer: drawerDiff, safe: safeDiff },
      after: { drawer: countedDrawer, safe: countedSafe },
      offset: { kind: offset, accounts: offsetLines.map((l) => ({ code: l.code, name: l.name })) },
      lines,
      source: {
        countedBy: 'owner',
        lastClose,
        lastCloseLeftInDrawer: money(lastClose.reduce((s, c) => s + c.leftInDrawer, 0)),
        cashLinesPosted: posted.n,
        lastCashPostingAt: posted.last,
      },
      nothingToPost: lines.length === 0,
    };
    const previewHash = createHash('sha256')
      .update(JSON.stringify({ c: preview.counted, b: [booksDrawer, a.safe.balance], o: offset, n: posted.n, l: lines.map((l) => [l.accountId, l.debit, l.credit]) }))
      .digest('hex');
    return { ...preview, previewHash, openDrawers: await this.openDrawers(tx, tenantId) };
  }

  /** What a reconciliation would post (posts nothing). */
  async previewReconciliation(tenantId: string, actor: CashActor, body: { countedDrawer?: unknown; countedSafe?: unknown; offset?: unknown }) {
    ownerOnly(actor);
    return this.db.transaction(async (tx: any) => this.buildPreview(tx, tenantId, body));
  }

  async confirmReconciliation(tenantId: string, actor: CashActor, body: { countedDrawer?: unknown; countedSafe?: unknown; offset?: unknown; previewHash?: unknown; reason?: unknown; backupReference?: unknown }) {
    ownerOnly(actor);
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 5) throw new OpeningCashRefused('CASH_REASON_REQUIRED', 'Say why the books are being brought to this count (at least 5 characters).', 400);
    const check = (p: Awaited<ReturnType<OpeningCashService['buildPreview']>>) => {
      if (p.openDrawers > 0) throw new OpeningCashRefused('DRAWER_OPEN', 'Close every open drawer (day or shift) before reconciling: its count is not final yet.', 409, { openDrawers: p.openDrawers });
      if (String(body.previewHash ?? '') !== p.previewHash) {
        throw new OpeningCashRefused('PREVIEW_STALE', 'The books or the count changed since this preview. Review the new preview and confirm again.', 409, { preview: p });
      }
      if (p.nothingToPost) throw new OpeningCashRefused('CASH_ALREADY_MATCHES', 'The books already match the count; nothing to post.', 409);
    };
    // 1. The confirmed preview must still hold (nothing is backed up for a stale or empty one).
    check(await this.db.transaction(async (tx: any) => this.buildPreview(tx, tenantId, body)));
    // 2. A backup before anything is posted (owner decision 2026-09-29). Simple / Network back up the whole database on
    //    this PC; if that fails, nothing is posted. Cloud has no per-shop backup here: the owner names the operator's
    //    backup taken for this reconciliation, which is recorded (open question for the owner, decisions record).
    let backup: { kind: 'database' | 'operator'; ref: string };
    if (readEdition() === 'cloud') {
      const ref = String(body.backupReference ?? '').trim();
      if (ref.length < 3) throw new OpeningCashRefused('BACKUP_REFERENCE_REQUIRED', "Name the backup taken of the shop's data before this reconciliation (for example the operator's backup id).", 400);
      backup = { kind: 'operator', ref: ref.slice(0, 200) };
    } else {
      try {
        backup = { kind: 'database', ref: (await reconciliationBackup()).filename };
      } catch (e: any) {
        throw new OpeningCashRefused('BACKUP_FAILED', `The backup before the reconciliation failed, so nothing was posted: ${String(e?.message || 'unknown error').slice(0, 200)}`, 409);
      }
    }
    // 3. Post, re-checking the preview inside the transaction (a change since the backup makes it stale).
    return this.db.transaction(async (tx: any) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('cash_opening:' || $1))`, [tenantId]);
      const p = await this.buildPreview(tx, tenantId, body);
      check(p);
      const row = (await tx.query(
        `INSERT INTO cash_reconciliations (tenant_id, counted_drawer, counted_safe, books_drawer, books_safe, drawer_difference, safe_difference, source, reason, preview_hash, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11) RETURNING id`,
        [tenantId, p.counted.drawer, p.counted.safe, p.books.drawer, p.books.safe, p.difference.drawer, p.difference.safe, JSON.stringify({ ...p.source, offset: p.offset, backup }), reason, p.previewHash, actor.id]
      ))[0];
      const j = await this.postJournal(tx, tenantId, {
        reference: 'CASH-RECON',
        description: `Cash reconciled to the owner's count (drawer ${p.books.drawer.toFixed(2)} → ${p.counted.drawer.toFixed(2)}, safe ${p.books.safe.toFixed(2)} → ${p.counted.safe.toFixed(2)}): ${reason}`,
        sourceModule: 'CashReconciliation',
        sourceId: row.id,
        lines: p.lines,
      });
      await tx.query(`UPDATE cash_reconciliations SET journal_entry_id = $1 WHERE id = $2`, [j, row.id]);
      await writeAudit(tx, tenantId, {
        entity: 'cash', entityId: row.id, action: 'cash_reconciled', actor: { id: actor.id, name: actor.name ?? '', role: actor.role }, reason,
        before: { drawer: p.books.drawer, safe: p.books.safe }, after: { drawer: p.counted.drawer, safe: p.counted.safe, difference: p.difference, offset: p.offset, journalEntryId: j, previewHash: p.previewHash, backup },
      });
      return { reconciliation: { id: row.id, journalEntryId: j, reason, backup }, preview: p };
    });
  }
}

let instance: OpeningCashService | null = null;
export function getOpeningCashService(): OpeningCashService {
  if (!instance) instance = new OpeningCashService();
  return instance;
}
