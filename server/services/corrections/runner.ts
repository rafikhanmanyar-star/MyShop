/**
 * Corrections runner (plan §3, §6, §9): adapter registry, the preview/commit run and request bookkeeping. Preview runs the real correction in a transaction that is always
 * rolled back, so what the dialog shows is exactly what posting does. Submit runs it again and commits only
 * if the effects still match the preview the user confirmed. Every request is idempotent by key.
 */
import type { CashSourceRequest } from '../cashDrawer.js';
import { routeJournalToSafe, safeAccountId } from '../safeCash.js';
import { cashAccountIds, counterCashRuleApplies } from '../cashDrawer.js';
import { accountNet, describeLines } from './ledger.js';
import { createHash } from 'crypto';
import { getDatabaseService } from '../databaseService.js';
import { tenantTodayYmd } from '../../utils/shopTimezone.js';
import {
  Actor,
  ActorRole,
  CorrectionAction,
  CorrectionAdapter,
  CorrectionBlocked,
  CorrectionEntity,
  CorrectionInputError,
  CorrectionPreview,
  CorrectionResult,
  PreviewBuilder,
} from './types.js';
import { writeAudit } from './audit.js';
import { approvalRequired, verifyApprover } from './approvals.js';
import { purchaseBillAdapter } from './adapters/purchaseBill.js';
import { supplierPaymentAdapter } from './adapters/supplierPayment.js';
import { expenseAdapter } from './adapters/expense.js';
import { khataPaymentAdapter } from './adapters/khataPayment.js';
import { khataEntryAdapter } from './adapters/khataEntry.js';
import { saleAdapter } from './adapters/sale.js';
import { salesReturnAdapter } from './adapters/salesReturn.js';
import { assertSaleActionAvailable, assertSaleGate, RequestOrigin, SALE_KINDS, saleTitle } from './saleGate.js';

const ADAPTERS: Partial<Record<CorrectionEntity, CorrectionAdapter>> = {
  purchase_bill: purchaseBillAdapter,
  supplier_payment: supplierPaymentAdapter,
  expense: expenseAdapter,
  khata_payment: khataPaymentAdapter,
  khata_entry: khataEntryAdapter,
  sale: saleAdapter,
  sales_return: salesReturnAdapter,
};

export function adapterFor(entity: string): CorrectionAdapter {
  const a = ADAPTERS[entity as CorrectionEntity];
  if (!a) throw new CorrectionInputError(`Unknown entry type: ${entity}`, 'UNKNOWN_ENTITY', 400);
  return a;
}

export interface CorrectionInput {
  entity: string;
  id: string;
  action: CorrectionAction;
  edited?: unknown;
  reason?: string;
  idempotencyKey?: string;
  previewHash?: string;
  approver?: { username?: string; password?: string };
  sendForApproval?: boolean;
  /** UAT F12: the drawer or safe a cash-moving correction uses; checked by the adapter, never assumed. */
  cashSource?: CashSourceRequest | null;
}

export interface SessionUser {
  userId: string;
  role: string;
  terminalId?: string | null;
  /** The request's TCP peer (req.socket.remoteAddress), set by the route; never from the body or a header. */
  remoteAddress?: string | null;
}

/** Who is calling from where, for the sale gate (WP-17b §R.5): the caller, not the requester of a pending request. */
export interface GateContext {
  userId: string;
  origin: RequestOrigin;
}

export function gateOf(user: SessionUser): GateContext {
  return { userId: user.userId, origin: { remoteAddress: user.remoteAddress ?? null } };
}

export interface PreviewResponse {
  preview: CorrectionPreview;
  previewHash: string;
  blocking: { code: string; text: string }[];
  approvalRequired: boolean;
  pendingRequestId: string | null;
}

class Rollback extends Error {
  constructor(readonly result: CorrectionResult) {
    super('preview rollback');
  }
}

export class PreviewChanged extends Error {
  constructor(readonly preview: CorrectionPreview, readonly hash: string) {
    super('preview changed');
  }
}

const db = () => getDatabaseService();

export function assertPostgres(): void {
  if (db().getType() !== 'postgres') {
    throw new CorrectionInputError('Corrections need the PostgreSQL database.', 'NOT_AVAILABLE', 409);
  }
}

export async function loadActor(tenantId: string, userId: string, fallbackRole?: string): Promise<Actor> {
  const rows = await db().query(`SELECT id, name, role FROM users WHERE tenant_id = $1 AND id = $2`, [tenantId, userId]);
  const role = (rows[0]?.role || fallbackRole || 'pos_cashier') as ActorRole;
  return { id: userId, name: rows[0]?.name || 'Unknown user', role };
}

export function assertAllowed(adapter: CorrectionAdapter, actor: Actor, action: string): void {
  assertSaleActionAvailable(adapter.entity, action);
  if (!adapter.roles.includes(actor.role)) {
    throw new CorrectionInputError('Your role cannot correct this kind of entry.', 'FORBIDDEN', 403);
  }
  if (!adapter.actions.includes(action as CorrectionAction)) {
    throw new CorrectionInputError(`This entry can only be ${adapter.actions.join(' or ')}d.`, 'ACTION_NOT_ALLOWED', 400);
  }
}

export function cleanReason(reason: unknown): string {
  const r = String(reason ?? '').trim();
  if (r.length < 5) throw new CorrectionInputError('Give a reason of at least 5 characters.', 'REASON_REQUIRED', 400);
  if (r.length > 500) throw new CorrectionInputError('Keep the reason under 500 characters.', 'REASON_TOO_LONG', 400);
  return r;
}

export function hashPreview(p: CorrectionPreview): string {
  const stable = { title: p.title, effects: p.effects, warnings: p.warnings, journalLines: p.journalLines, postingDate: p.postingDate };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

export function toPreview(entity: CorrectionEntity, id: string, action: CorrectionAction, b: PreviewBuilder, today: string): CorrectionPreview {
  return { entity, entityId: id, action, title: b.title, postingDate: today, effects: b.effects, warnings: b.warnings, journalLines: b.journalLines, numbers: b.numbers };
}

interface RunOptions {
  tenantId: string;
  adapter: CorrectionAdapter;
  id: string;
  action: CorrectionAction;
  edited: unknown;
  actor: Actor;
  approver: { id: string; name: string } | null;
  reason: string;
  commit: boolean;
  cashSource?: CashSourceRequest | null;
  /** The caller and where the request came from; required for sale kinds (checked before any lock). */
  gate?: GateContext;
  /** Inside the transaction, before the adapter: returns the request id (commit runs only). */
  begin?: (tx: any) => Promise<string>;
  /** Inside the transaction, after the adapter (commit runs only). */
  finish?: (tx: any, requestId: string, preview: CorrectionPreview, hash: string, result: CorrectionResult) => Promise<void>;
}

/** Ledger balances of the drawer's cash accounts and of Cash in Safe (WP-21-D5 previews). */
async function cashBalances(tx: any, tenantId: string): Promise<{ accountId: string; name: string; balance: number; isSafe: boolean }[]> {
  const safe = await safeAccountId(tx, tenantId);
  const ids = [...new Set([...(await cashAccountIds(tx, tenantId)).chartIds, safe])];
  const names = new Map<string, string>((await tx.query(`SELECT id, name FROM accounts WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenantId, ids])).map((r: any) => [String(r.id), String(r.name)]));
  const out = [];
  for (const id of ids) out.push({ accountId: id, name: names.get(id) ?? 'Cash', balance: await accountNet(tx, tenantId, id), isSafe: id === safe });
  return out;
}

export async function run(o: RunOptions): Promise<{ preview: CorrectionPreview; hash: string; result: CorrectionResult | null; blocked: CorrectionBlocked | null }> {
  const today = await tenantTodayYmd(o.tenantId);
  const b = new PreviewBuilder();
  const snapshot = () => {
    const p = toPreview(o.adapter.entity, o.id, o.action, b, today);
    return { preview: p, hash: hashPreview(p) };
  };
  if (SALE_KINDS.has(o.adapter.entity)) {
    // WP-17b gate: before any transaction or lock. No path reaches a sale adapter without it.
    try {
      if (!o.gate) throw new CorrectionInputError('Sale corrections need the caller and the request origin.', 'NOT_AVAILABLE', 409);
      await assertSaleGate(o.tenantId, o.adapter.entity, o.action, o.gate.userId, o.gate.origin);
    } catch (e) {
      if (e instanceof CorrectionBlocked) {
        const t = await saleTitle(o.tenantId, o.adapter.entity, o.id);
        if (t) b.title = t;
        return { ...snapshot(), result: null, blocked: e };
      }
      throw e;
    }
  }
  try {
    const result = await db().transaction(async (tx: any) => {
      const requestId = o.commit && o.begin ? await o.begin(tx) : 'preview';
      // WP-21-D5: for cash to or from the safe, the balances before the correction (shown next to the ones after).
      // uat.30: outside Simple a reversal may follow its original into the safe (shiftAttach), so the balances are taken first.
      const safeBefore = o.cashSource?.safe || !counterCashRuleApplies() ? await cashBalances(tx, o.tenantId) : null;
      const runCtx = { tx, tenantId: o.tenantId, actor: o.actor, approver: o.approver, requestId, reason: o.reason, today, preview: b, cashSource: o.cashSource ?? null };
      const r = await o.adapter.run(
        runCtx,
        o.id,
        o.action,
        o.edited
      );
      // WP-21-D5: a correction whose cash goes to or from the safe moves it in Cash in Safe, not a drawer's cash account.
      // Its journals are the ones written in this transaction (created_at is the transaction's start time). Done in the
      // preview too, and the lines it adds and the balances after are shown, so the preview is what the post books.
      if (runCtx.cashSource?.safe && safeBefore) {
        const js = await tx.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND created_at = LOCALTIMESTAMP`, [o.tenantId]);
        const added: { accountId: string; debit: number; credit: number; memo?: string }[] = [];
        for (const j of js) {
          const known = new Set((await tx.query(`SELECT id FROM ledger_entries WHERE tenant_id = $1 AND journal_entry_id = $2`, [o.tenantId, j.id])).map((x: any) => String(x.id)));
          await routeJournalToSafe(tx, o.tenantId, j.id);
          const rows = await tx.query(`SELECT id, account_id, debit, credit FROM ledger_entries WHERE tenant_id = $1 AND journal_entry_id = $2 ORDER BY id`, [o.tenantId, j.id]);
          for (const x of rows) if (!known.has(String(x.id))) added.push({ accountId: String(x.account_id), debit: Number(x.debit) || 0, credit: Number(x.credit) || 0, memo: 'cash to / from the safe' });
        }
        if (added.length) {
          // A stable order (ledger ids are random): the preview and the post must list the same lines alike.
          const moved = (await describeLines(tx, o.tenantId, added)).sort((x, y) =>
            `${x.accountCode}|${x.debit > 0 ? 0 : 1}|${x.debit + x.credit}`.localeCompare(`${y.accountCode}|${y.debit > 0 ? 0 : 1}|${y.debit + y.credit}`));
          b.journalLines = [...b.journalLines, ...moved];
          const after = await cashBalances(tx, o.tenantId);
          for (const a of after) {
            const was = safeBefore.find((x) => x.accountId === a.accountId)?.balance ?? 0;
            const touched = added.some((l) => l.accountId === a.accountId);
            if (Math.abs(a.balance - was) >= 0.005 || a.isSafe || touched) b.effect({ group: 'money', label: a.isSafe ? 'Cash in Safe' : `${a.name} (after the safe move)`, before: was, after: a.balance, unit: 'money' });
          }
          b.warn('CASH_VIA_SAFE', "The cash goes to or from the safe: Cash in Safe moves, and the drawer's cash account ends where it was (the last journal lines).");
        }
      }
      if (!o.commit) throw new Rollback(r);
      const s = snapshot();
      await o.finish?.(tx, requestId, s.preview, s.hash, r);
      return r;
    });
    return { ...snapshot(), result, blocked: null };
  } catch (e) {
    if (e instanceof Rollback) return { ...snapshot(), result: e.result, blocked: null };
    if (e instanceof CorrectionBlocked) return { ...snapshot(), result: null, blocked: e };
    throw e;
  }
}

export async function pendingFor(tenantId: string, entity: string, id: string): Promise<string | null> {
  const r = await db().query(
    `SELECT id FROM correction_requests WHERE tenant_id = $1 AND entity = $2 AND entity_id = $3 AND status = 'pending' LIMIT 1`,
    [tenantId, entity, id]
  );
  return r[0]?.id ?? null;
}

export function requestResponse(r: any) {
  const result = typeof r.result === 'string' ? JSON.parse(r.result) : r.result;
  return { status: r.status, requestId: r.id, ...(result || {}), decisionReason: r.decision_reason ?? null };
}

export async function afterCommit(tenantId: string, entity: CorrectionEntity): Promise<void> {
  const { notifyDailyReportUpdated } = await import('../dailyReportNotify.js');
  notifyDailyReportUpdated(tenantId).catch(() => {});
  if (entity === 'purchase_bill' || entity === 'sale' || entity === 'sales_return') {
    const { invalidateInventorySkuListCache, getShopService } = await import('../shopService.js');
    invalidateInventorySkuListCache(tenantId);
    (getShopService() as any).invalidateDashboardOverviewCache?.(tenantId);
  }
}

async function auditApplied(tx: any, tenantId: string, o: { adapter: CorrectionAdapter; id: string; action: CorrectionAction; actor: Actor; approver: { id: string; name: string } | null; reason: string; terminalId: string | null }, requestId: string, preview: CorrectionPreview, result: CorrectionResult) {
  const base = { actor: o.actor, approver: o.approver, terminalId: o.terminalId, requestId, reason: o.reason };
  const summary = o.action === 'edit'
    ? `Corrected: reversal ${result.reversal.number}, corrected entry ${result.corrected?.number ?? ''}`
    : `Reversed by ${result.reversal.number}`;
  await writeAudit(tx, tenantId, {
    ...base, entity: o.adapter.entity, entityId: o.id, action: o.action === 'edit' ? 'corrected' : 'reversed',
    before: { title: preview.title }, after: { summary, result, effects: preview.effects, warnings: preview.warnings, journalLines: preview.journalLines },
  });
  await writeAudit(tx, tenantId, {
    ...base, entity: o.adapter.entity, entityId: result.reversal.id, action: 'reversal_posted',
    after: { summary: `${result.reversal.number} reverses ${preview.title.ref} of ${preview.title.date}` },
  });
  if (result.corrected) {
    await writeAudit(tx, tenantId, {
      ...base, entity: o.adapter.entity, entityId: result.corrected.id, action: 'correction_posted',
      after: { summary: `${result.corrected.number} replaces ${preview.title.ref} of ${preview.title.date}` },
    });
  }
}

export interface ExecuteOptions {
  adapter: CorrectionAdapter;
  input: CorrectionInput;
  actor: Actor;
  approver: { id: string; name: string } | null;
  reason: string;
  terminalId: string | null;
  expectedHash: string | null;
  existingRequestId?: string;
  gate?: GateContext;
}

export async function execute(tenantId: string, x: ExecuteOptions) {
  const { adapter, input } = x;
  let out;
  let requestId = '';
  try {
    out = await run({
      tenantId, adapter, id: input.id, action: input.action, edited: input.edited, actor: x.actor, approver: x.approver,
      reason: x.reason, commit: true, gate: x.gate, cashSource: input.cashSource ?? null,
      begin: async (tx) => {
        if (x.existingRequestId) {
          const u = await tx.query(
            `UPDATE correction_requests SET status = 'applied', approver_id = $1, approver_name = $2, decided_at = NOW(), updated_at = NOW()
             WHERE tenant_id = $3 AND id = $4 AND status = 'pending' RETURNING id`,
            [x.approver?.id ?? null, x.approver?.name ?? null, tenantId, x.existingRequestId]
          );
          if (!u.length) throw new CorrectionInputError('This request has already been decided.', 'REQUEST_DECIDED', 409);
          requestId = u[0].id;
          return requestId;
        }
        const ins = await tx.query(
          `INSERT INTO correction_requests (tenant_id, idempotency_key, entity, entity_id, action, status, reason, payload,
             requested_by, requested_by_name, requested_role, terminal_id, approver_id, approver_name, decided_at, cash_source)
           VALUES ($1, $2, $3, $4, $5, 'applied', $6, $7::jsonb, $8, $9, $10, $11, $12, $13, NOW(), $14::jsonb) RETURNING id`,
          [tenantId, input.idempotencyKey, adapter.entity, input.id, input.action, x.reason, JSON.stringify(input.edited ?? null),
            x.actor.id, x.actor.name, x.actor.role, x.terminalId, x.approver?.id ?? null, x.approver?.name ?? null,
            input.cashSource ? JSON.stringify(input.cashSource) : null]
        );
        requestId = ins[0].id;
        return requestId;
      },
      finish: async (tx, requestId, preview, hash, result) => {
        if (x.expectedHash && hash !== x.expectedHash) throw new PreviewChanged(preview, hash);
        await auditApplied(tx, tenantId, { adapter, id: input.id, action: input.action, actor: x.actor, approver: x.approver, reason: x.reason, terminalId: x.terminalId }, requestId, preview, result);
        await tx.query(
          `UPDATE correction_requests SET result = $1::jsonb, preview = $2::jsonb, preview_hash = $3, updated_at = NOW() WHERE tenant_id = $4 AND id = $5`,
          [JSON.stringify(result), JSON.stringify(preview), hash, tenantId, requestId]
        );
      },
    });
  } catch (e: any) {
    if (e instanceof PreviewChanged) {
      throw Object.assign(new CorrectionInputError('What this correction does has changed since you checked it. Review it again.', 'PREVIEW_CHANGED', 409), {
        preview: e.preview, previewHash: e.hash,
      });
    }
    if (e?.code === '23505' && String(e?.constraint || '').includes('ux_correction_requests_key')) {
      const again = await db().query(`SELECT * FROM correction_requests WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, input.idempotencyKey]);
      if (again.length) return requestResponse(again[0]);
    }
    throw e;
  }
  if (out.blocked) throw out.blocked;
  await afterCommit(tenantId, adapter.entity);
  const rows = await db().query(`SELECT * FROM correction_requests WHERE tenant_id = $1 AND id = $2`, [tenantId, requestId]);
  return requestResponse(rows[0]);
}

