/**
 * WP-17 corrections engine: shared types. Plan: docs/revamp/plans/WP-17-PLAN.md §3, §5, §R.
 * A correction never deletes or rewrites a posted row. Reverse = a linked mirror document dated the shop's
 * today; Edit = reverse + a corrected document (<ref>-A) in the same transaction.
 */

export type CorrectionEntity =
  | 'purchase_bill'
  | 'supplier_payment'
  | 'expense'
  | 'khata_payment'
  | 'khata_entry'
  | 'sale'
  | 'sales_return';

export type CorrectionAction = 'reverse' | 'edit';
export type ActorRole = 'admin' | 'accountant' | 'pos_cashier';

export const ENTITY_LABEL: Record<CorrectionEntity, string> = {
  purchase_bill: 'Purchase bill',
  supplier_payment: 'Supplier payment',
  expense: 'Expense',
  khata_payment: 'Khata payment',
  khata_entry: 'Khata entry',
  sale: 'Sale',
  sales_return: 'Sales return',
};

export interface Actor {
  id: string;
  name: string;
  role: ActorRole;
}

/** One line of "What changes". Amounts are rounded to 2 dp; quantities to 3 dp. */
export interface EffectRow {
  group: 'stock' | 'money' | 'books' | 'links';
  label: string;
  before?: number | null;
  after?: number | null;
  delta?: number | null;
  unit?: 'qty' | 'money';
  note?: string;
}

export interface JournalLinePreview {
  accountCode: string | null;
  accountName: string;
  debit: number;
  credit: number;
  memo?: string;
}

export interface CorrectionMessage {
  code: string;
  text: string;
  /** Documents to open first (e.g. the returns to reverse before their sale). */
  links?: { entity: CorrectionEntity; id: string; label: string }[];
}

export interface CorrectionPreview {
  entity: CorrectionEntity;
  entityId: string;
  action: CorrectionAction;
  title: { kindLabel: string; ref: string; date: string; amount: number; status: string };
  postingDate: string;
  effects: EffectRow[];
  warnings: CorrectionMessage[];
  journalLines: JournalLinePreview[];
  /** Numbers the posting will use (shown, not part of the hash: they may move by the time of submit). */
  numbers: { reversal?: string; corrected?: string };
}

export interface CorrectionResult {
  reversal: { id: string; number: string };
  corrected?: { id: string; number: string };
}

/** Thrown by an adapter when the correction cannot be made; nothing is written (the transaction rolls back). */
export class CorrectionBlocked extends Error {
  readonly blocking: CorrectionMessage[];
  readonly statusCode = 409;
  readonly code = 'CORRECTION_BLOCKED';
  constructor(blocking: CorrectionMessage[] | CorrectionMessage) {
    const list = Array.isArray(blocking) ? blocking : [blocking];
    super(list.map((b) => b.text).join(' '));
    this.blocking = list;
  }
}

export class CorrectionInputError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(message: string, code = 'INVALID_CORRECTION', statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Posted records are corrected, never edited or deleted in place (owner decision 1). Legacy edit/delete
 * routes answer 409 with this code so every client (old ones included) shows where to go instead.
 */
export class UseCorrectionsError extends Error {
  readonly statusCode = 409;
  readonly code = 'USE_CORRECTIONS';
  readonly entity: CorrectionEntity | 'journal';
  readonly entityId: string;
  constructor(entity: CorrectionEntity | 'journal', entityId: string, message: string) {
    super(message);
    this.entity = entity;
    this.entityId = entityId;
  }
}

/** JSON body for an error thrown by a service (keeps code/entity/id/blocking when present). */
export function errorBody(e: any): Record<string, unknown> {
  const body: Record<string, unknown> = { error: e?.message || 'Request failed' };
  if (e?.code && typeof e.code === 'string' && !/^[0-9A-Z]{5}$/.test(e.code)) body.code = e.code;
  if (e instanceof UseCorrectionsError) {
    body.entity = e.entity;
    body.id = e.entityId;
  }
  if (e instanceof CorrectionBlocked) body.blocking = e.blocking;
  return body;
}

export interface AdapterContext {
  tx: any;
  tenantId: string;
  actor: Actor;
  approver: { id: string; name: string } | null;
  requestId: string;
  reason: string;
  /** Shop's calendar date (YYYY-MM-DD) in its timezone — the posting date of every row the engine writes. */
  today: string;
  preview: PreviewBuilder;
  /** UAT F12: the drawer ({ shiftId }) or safe ({ safe, note }) a cash-moving correction was asked to use. */
  cashSource?: { shiftId?: string | null; safe?: boolean; note?: string | null } | null;
}

export interface CorrectionAdapter {
  entity: CorrectionEntity;
  /** Roles that may correct this kind at all (approval rules apply on top for cashiers). */
  roles: readonly ActorRole[];
  actions: readonly CorrectionAction[];
  /** Runs the whole correction inside ctx.tx: locks, checks, writes, and fills ctx.preview. */
  run(ctx: AdapterContext, id: string, action: CorrectionAction, edited: unknown): Promise<CorrectionResult>;
  /** Ids of every document linked to this one (mirror, corrected), for the audit trail. */
  relatedIds(db: any, tenantId: string, id: string): Promise<string[]>;
  /** What happened before any correction (posted by, payments applied), for the audit trail. */
  history?(db: any, tenantId: string, id: string): Promise<{ at: string; text: string }[]>;
}

export class PreviewBuilder {
  title: CorrectionPreview['title'] = { kindLabel: '', ref: '', date: '', amount: 0, status: 'posted' };
  effects: EffectRow[] = [];
  warnings: CorrectionMessage[] = [];
  journalLines: JournalLinePreview[] = [];
  numbers: CorrectionPreview['numbers'] = {};

  effect(row: EffectRow): void {
    const r = { ...row };
    const rq = (v: number | null | undefined) =>
      v == null ? v : row.unit === 'qty' ? Math.round(v * 1000) / 1000 : Math.round(v * 100) / 100;
    r.before = rq(row.before);
    r.after = rq(row.after);
    r.delta = rq(row.delta);
    this.effects.push(r);
  }

  warn(code: string, text: string): void {
    this.warnings.push({ code, text });
  }
}

export const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
export const num = (v: unknown): number => {
  const n = parseFloat(String(v ?? 0));
  return Number.isFinite(n) ? n : 0;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "25 Sep": the dialog's own date style (ICU's en-GB short month would print "Sept"). */
export function fmtDay(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** "25 Sep 09:05". */
export function fmtDayTime(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return `${fmtDay(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
