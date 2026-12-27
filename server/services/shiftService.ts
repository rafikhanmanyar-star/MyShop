import {validClosing, tenderBucket} from '../shared/validClosing.js';
import { daySales, type SalesScope } from './daySales.js';
import { getDatabaseService } from './databaseService.js';
import { getAccountingService } from './accountingService.js';
import { writeAudit } from './corrections/audit.js';
import { computeLegacyShiftStats } from './shiftStatsLegacy.js';

/** Anything with a query method: the database service or a transaction client. */
type Q = { query: (sql: string, params?: any[]) => Promise<any[]> };

/** Stored figures of a closed shift (WP-17b plan §6); served unchanged for as long as the shift stays closed. */
export const Z_SNAPSHOT_VERSION = 1;
const SNAPSHOT_COLUMNS = ['z_snapshot', 'z_snapshot_version', 'z_snapshot_at'];

/** The shift row as the API has always returned it (the stored snapshot is served through the stats). */
function publicShift<T>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const out: any = { ...(row as any) };
  if(out.status==='closed' && 'z_snapshot' in out)out.savedClosingAvailable=validClosing(parseSnapshot(out.z_snapshot),out);
  for (const k of SNAPSHOT_COLUMNS) delete out[k];
  return out;
}

const NOT_MIRROR = `correction_status IS DISTINCT FROM 'reversal'`;

function tenderBuckets() {
  return { paymentBreakdown: {} as Record<string, number>, cashCollected: 0, cardCollected: 0, bankTransfer: 0, mobileWallet: 0, creditSales: 0 };
}
type Buckets = ReturnType<typeof tenderBuckets>;
function addTender(b: Buckets, methodRaw: string, a: number) {
  const m = methodRaw.trim().toLowerCase();
  b.paymentBreakdown[m] = (b.paymentBreakdown[m] || 0) + a;
  b[tenderBucket(m)] += a;
}
function addSaleTenders(b: Buckets, s: any) {
  const details = Array.isArray(s.payment_details) ? s.payment_details : null;
  if (s.payment_method === 'Hybrid COD') return;
  if (details && details.length > 0) {
    // Mirror createSale and replayTenders in entry order. Gross tenders include
    // change_due, but net tenders and signed correction mirrors already exclude it.
    let remaining = Math.round(Number(s.grand_total) * 100);
    for (const p of details) {
      const amount = Math.round(Number(p.amount || 0) * 100);
      const applied = remaining < 0 ? amount : Math.min(amount, remaining);
      if (remaining >= 0) remaining -= applied;
      addTender(b, p.method || p.type || 'Cash', applied / 100);
    }
  } else {
    addTender(b, s.payment_method || 'Cash', parseFloat(s.grand_total || 0));
  }
}

/**
 * Live figures of a shift. Original activity only: sales linked by shift_id, or by terminal + cashier + time
 * window (older sales without shift_id). Correction mirrors never match the window; the ones attached to this
 * shift (explicit shift_id, WP-17b §R.1) are added on top and listed under `corrections`, which is present
 * only when there are any, so a shift without corrections gives exactly the figures it always did.
 * Returns: a sale keeps its tenders in its own shift whether or not it was returned later (status 'Refunded' is a
 * full return, not a sale that never happened); what a return paid out in cash is taken from the return itself, in
 * the shift it was made in, by its refund method (UAT F05: a fully returned cash sale was counted twice, a partial
 * cash refund not at all, and a refund to khata was taken out of the drawer).
 */
export async function computeLiveShiftStats(q: Q, tenantId: string, shift: any): Promise<ShiftStats> {
  const shiftId = shift.id;
  const closingTime = shift.closing_time || '9999-12-31T23:59:59.999Z';
  const window = [tenantId, shiftId, shift.terminal_id, shift.cashier_id, shift.opening_time, closingTime];
  const sales = await q.query(
    `SELECT id, grand_total, change_due, payment_method, payment_details
     FROM shop_sales
     WHERE tenant_id = $1 AND status IN ('Completed', 'Refunded') AND ${NOT_MIRROR}
       AND (
         shift_id = $2
         OR (shift_id IS NULL AND held_sale_id IS NULL AND terminal_id IS NOT DISTINCT FROM $3 AND user_id IS NOT DISTINCT FROM $4 AND created_at >= $5 AND created_at <= $6)
       )
     ORDER BY created_at ASC`,
    window
  );
  // Guard against imported invoices accidentally carrying a cashier association.
  const counterSales = sales.filter((r:any)=>r.payment_method!=='Hybrid COD');
  const grossSales = counterSales.reduce((sum: number, r: any) => sum + parseFloat(r.grand_total || 0), 0);
  const totalTransactions = counterSales.length;
  const totalItemsResult = await q.query(
    `SELECT COALESCE(SUM(si.quantity), 0) as qty
     FROM shop_sale_items si
     INNER JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = $1 AND s.status IN ('Completed', 'Refunded') AND s.payment_method IS DISTINCT FROM 'Hybrid COD' AND s.${NOT_MIRROR}
       AND (s.shift_id = $2 OR (s.shift_id IS NULL AND s.held_sale_id IS NULL AND s.terminal_id IS NOT DISTINCT FROM $3 AND s.user_id IS NOT DISTINCT FROM $4 AND s.created_at >= $5 AND s.created_at <= $6))`,
    window
  );
  const totalItemsSold = parseInt(totalItemsResult[0]?.qty || '0', 10);

  const b = tenderBuckets();
  for (const s of counterSales as any[]) addSaleTenders(b, s);

  // Original returns made in this shift (explicit shift_id, or by its cashier within its time window: returns do
  // not record their shift). Their reversals are counted below with the other corrections attached to the shift.
  const refundRows = await q.query(
    `SELECT COUNT(*) as cnt, COALESCE(SUM(total_return_amount), 0) as total,
            COALESCE(SUM(total_return_amount) FILTER (WHERE refund_method = 'CASH'), 0) as cash_out
     FROM shop_sales_returns
     WHERE tenant_id = $1 AND reverses_id IS NULL AND correction_status IS DISTINCT FROM 'reversal'
       AND (shift_id = $2 OR (shift_id IS NULL AND created_by IS NOT DISTINCT FROM $3 AND created_at >= $4 AND created_at <= $5))`,
    [tenantId, shiftId, shift.cashier_id, shift.opening_time, closingTime]
  );
  const totalRefundAmount = parseFloat(refundRows[0]?.total || 0);
  const refundCount = parseInt(refundRows[0]?.cnt || '0', 10);
  const cashRefunded = parseFloat(refundRows[0]?.cash_out || 0);

  // Cash khata receipts taken into this drawer (UAT F11), less the reversals that paid them back out of it.
  const khataRows = await q.query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'credit' THEN amount ELSE -amount END), 0) AS net
     FROM khata_ledger WHERE tenant_id = $1 AND shift_id = $2 AND cash_source = 'drawer'`,
    [tenantId, shiftId]
  );
  const khataCashReceived = parseFloat(khataRows[0]?.net || 0);

  const expenseRows = await q.query(
    `SELECT COALESCE(SUM(amount), 0) as total FROM shift_expenses WHERE tenant_id = $1 AND shift_id = $2`,
    [tenantId, shiftId]
  );
  const shiftExpenses = parseFloat(expenseRows[0]?.total || 0);
  const pettyCashUsed = shiftExpenses;

  // Corrections attached to this shift (explicit shift_id only).
  const saleMirrors = await q.query(
    `SELECT id, sale_number, grand_total, payment_method, payment_details, reverses_id
     FROM shop_sales WHERE tenant_id = $1 AND shift_id = $2 AND correction_status = 'reversal' ORDER BY created_at, id`,
    [tenantId, shiftId]
  );
  const returnMirrors = await q.query(
    `SELECT m.id, m.return_number, m.total_return_amount, m.refund_method, m.reverses_id, m.original_sale_id,
            s.shift_id AS sale_shift_id, s.terminal_id AS sale_terminal_id, s.user_id AS sale_user_id, s.created_at AS sale_created_at
     FROM shop_sales_returns m
     LEFT JOIN shop_sales s ON s.id = m.original_sale_id AND s.tenant_id = m.tenant_id
     WHERE m.tenant_id = $1 AND m.shift_id = $2 AND m.correction_status = 'reversal' ORDER BY m.created_at, m.id`,
    [tenantId, shiftId]
  );

  let totalSales = grossSales;
  let returnCashBack = 0;
  let corrections: ShiftCorrections | undefined;
  if (saleMirrors.length || returnMirrors.length) {
    const cashBefore = b.cashCollected;
    for (const m of saleMirrors as any[]) {
      totalSales += parseFloat(m.grand_total || 0);
      addSaleTenders(b, m);
    }
    const saleCash = b.cashCollected - cashBefore;
    for (const m of returnMirrors as any[]) {
      // A cash refund left the drawer of the shift it was made in; reversing it brings the cash back into this one.
      if (m.refund_method === 'CASH') returnCashBack += -parseFloat(m.total_return_amount || 0);
    }
    corrections = {
      count: saleMirrors.length + returnMirrors.length,
      salesValue: saleMirrors.reduce((a: number, m: any) => a + parseFloat(m.grand_total || 0), 0),
      returnsValue: returnMirrors.reduce((a: number, m: any) => a + parseFloat(m.total_return_amount || 0), 0),
      cashEffect: saleCash + returnCashBack,
      entries: [
        ...saleMirrors.map((m: any) => ({ kind: 'sale' as const, id: m.id, number: m.sale_number, reversesId: m.reverses_id, amount: parseFloat(m.grand_total || 0) })),
        ...returnMirrors.map((m: any) => ({ kind: 'sales_return' as const, id: m.id, number: m.return_number, reversesId: m.reverses_id, amount: parseFloat(m.total_return_amount || 0) })),
      ],
    };
  }

  let riderCashReceived=0,riderReceiptCount=0,riderTracked=false;
  let salesScope: SalesScope|undefined;
  // A Hybrid invoice carries no drawer payment. Only signed staff handovers count.
  if (process.env.MYSHOP_HYBRID_ENABLED === 'true' && ['simple','network-main'].includes(process.env.MYSHOP_MODE || '') &&
      (await q.query("SELECT to_regclass('hybrid.receipts') IS NOT NULL AS installed"))[0]?.installed) {
    const [received] = await q.query('SELECT count(*)::int AS receipts,coalesce(sum(amount),0)/100.0 AS cash FROM hybrid.receipts WHERE tenant_id=$1 AND shift_id=$2',[tenantId,shiftId]);
    riderCashReceived=Number(received.cash);
    riderReceiptCount=Number(received.receipts);
    riderTracked=true;
    if(shift.is_day && process.env.MYSHOP_MODE==='simple')
      salesScope=await daySales(q,tenantId,shiftId,totalSales,totalTransactions,totalItemsSold);
  }
  const expectedCash =
    parseFloat(String(shift.opening_cash || 0)) +
    b.cashCollected + riderCashReceived +
    khataCashReceived -
    cashRefunded -
    pettyCashUsed +
    returnCashBack;

  const stats: ShiftStats = {
    totalSales,
    totalTransactions,
    averageBillValue: totalTransactions > 0 ? grossSales / totalTransactions : 0,
    totalItemsSold,
    paymentBreakdown: Object.entries(b.paymentBreakdown).map(([method, amount]) => ({ method, amount })),
    cashCollected: b.cashCollected,
    // UAT25 I-04: report the canonical receipt count (zero included) wherever rider receipts are recorded; omit it
    // where they are not (no riders in this edition), so no screen shows an invented or "unavailable" figure.
    ...(riderCashReceived||riderTracked?{riderCashReceived,riderReceiptCount}:{}),
    ...(salesScope?{salesScope}:{}),
    ...(['simple','network-main'].includes(process.env.MYSHOP_MODE||'')?{closingLayout:2,drawerRefunds:cashRefunded-returnCashBack}:{}),
    cardCollected: b.cardCollected,
    bankTransfer: b.bankTransfer,
    mobileWallet: b.mobileWallet,
    creditSales: b.creditSales,
    totalRefundAmount,
    refundCount,
    khataCashReceived,
    pettyCashUsed,
    shiftExpenses,
    expectedCash,
  };
  if (corrections) stats.corrections = corrections;
  return stats;
}

/** Read a shift row including its stored snapshot (internal). */
async function loadShiftRow(q: Q, tenantId: string, shiftId: string, lock = false): Promise<any | null> {
  const rows = await q.query(`SELECT * FROM cashier_shifts WHERE id = $1 AND tenant_id = $2${lock ? ' FOR UPDATE' : ''}`, [shiftId, tenantId]);
  return rows[0] ?? null;
}

function parseSnapshot(v: unknown): any {
  if (!v) return null;
  return typeof v === 'string' ? JSON.parse(v) : v;
}

/**
 * Freeze the figures of every closed shift, not yet snapshotted, that a correction of this sale could change
 * (a return reversal puts the sale back from Refunded to Completed). Runs inside the correction's transaction,
 * before anything changes, so the closed shift keeps serving exactly what it showed (WP-17b plan §6).
 */
export async function freezeClosedShiftsForSale(q: Q, tenantId: string, saleId: string): Promise<string[]> {
  const shifts = await q.query(
    `SELECT c.* FROM cashier_shifts c
     JOIN shop_sales s ON s.tenant_id = c.tenant_id AND s.id = $2
     WHERE c.tenant_id = $1 AND c.status = 'closed' AND c.z_snapshot IS NULL
       AND (s.shift_id = c.id OR (s.terminal_id IS NOT DISTINCT FROM c.terminal_id AND s.user_id IS NOT DISTINCT FROM c.cashier_id
            AND s.created_at >= c.opening_time AND s.created_at <= c.closing_time))
     ORDER BY c.id FOR UPDATE OF c`,
    [tenantId, saleId]
  );
  const frozen: string[] = [];
  for (const sh of shifts as any[]) {
    // Closed before 092: freeze what it has always shown (the pre-F05 figures), not today's model.
    const stats = await computeLegacyShiftStats(q, tenantId, sh);
    await q.query(
      `UPDATE cashier_shifts SET z_snapshot = $1::json, z_snapshot_version = $2, z_snapshot_at = NOW() WHERE id = $3 AND tenant_id = $4`,
      [JSON.stringify({ version: Z_SNAPSHOT_VERSION, source: 'frozen-before-correction', stats }), Z_SNAPSHOT_VERSION, sh.id, tenantId]
    );
    frozen.push(sh.id);
  }
  return frozen;
}

export interface CashierShift {
  id: string;
  tenant_id: string;
  cashier_id: string;
  terminal_id: string;
  opening_cash: number;
  opening_time: string;
  closing_cash_expected: number | null;
  closing_cash_actual: number | null;
  variance_amount: number | null;
  variance_reason: string | null;
  status: 'open' | 'closed';
  handed_over_to: string | null;
  closing_time: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShiftStats {
  totalSales: number;
  totalTransactions: number;
  averageBillValue: number;
  totalItemsSold: number;
  paymentBreakdown: { method: string; amount: number }[];
  cashCollected: number;
  riderCashReceived?: number;
  riderReceiptCount?: number;
  closingLayout?: number;
  drawerRefunds?: number;
  salesScope?: SalesScope;
  cardCollected: number;
  bankTransfer: number;
  mobileWallet: number;
  creditSales: number;
  totalRefundAmount: number;
  refundCount: number;
  /** Cash khata receipts taken into this drawer, less their reversals (UAT F11). Absent before 097. */
  khataCashReceived?: number;
  pettyCashUsed: number;
  shiftExpenses: number;
  expectedCash: number;
  /** Present only when corrections are attached to this shift (WP-17b). */
  corrections?: ShiftCorrections;
}

export interface ShiftCorrections {
  count: number;
  salesValue: number;
  returnsValue: number;
  /** Cash these corrections move in this shift's drawer (a sale reversal pays out, a return reversal takes back). */
  cashEffect: number;
  entries: { kind: 'sale' | 'sales_return'; id: string; number: string; reversesId: string; amount: number }[];
}

export interface CloseShiftPayload {
  closingCashActual: number;
  varianceReason?: string;
  handoverToUserId?: string;
  handoverAmount?: number;
}

export class ShiftService {
  private db = getDatabaseService();

  /** Get current open shift for cashier (optionally for a specific terminal). */
  async getCurrentShift(tenantId: string, cashierId: string, terminalId?: string): Promise<CashierShift | null> {
    let sql = `
      SELECT * FROM cashier_shifts
      WHERE tenant_id = $1 AND cashier_id = $2 AND status = 'open'
      ORDER BY opening_time DESC LIMIT 1
    `;
    const params: any[] = [tenantId, cashierId];
    if (terminalId) {
      sql = `
        SELECT * FROM cashier_shifts
        WHERE tenant_id = $1 AND cashier_id = $2 AND terminal_id = $3 AND status = 'open'
        ORDER BY opening_time DESC LIMIT 1
      `;
      params.push(terminalId);
    }
    const rows = await this.db.query(sql, params);
    return rows.length > 0 ? (publicShift(rows[0]) as CashierShift) : null;
  }

  /** Start a new shift. Fails if this cashier already has an open shift on this terminal. */
  async startShift(
    tenantId: string,
    cashierId: string,
    terminalId: string,
    openingCash: number
  ): Promise<CashierShift> {
    const existing = await this.getCurrentShift(tenantId, cashierId, terminalId);
    if (existing) {
      const err: any = new Error('You already have an open shift on this terminal. Close it first.');
      err.statusCode = 400;
      throw err;
    }
    const rows = await this.db.query(
      `INSERT INTO cashier_shifts (tenant_id, cashier_id, terminal_id, opening_cash)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [tenantId, cashierId, terminalId, openingCash]
    );
    return publicShift(rows[0]) as CashierShift;
  }

  /** Get shift by id; ensure tenant match. For cashier: ensure shift belongs to them. */
  async getShiftById(tenantId: string, shiftId: string): Promise<CashierShift | null> {
    const rows = await this.db.query(
      'SELECT * FROM cashier_shifts WHERE id = $1 AND tenant_id = $2',
      [shiftId, tenantId]
    );
    return rows.length > 0 ? (publicShift(rows[0]) as CashierShift) : null;
  }

  /** Compute stats for a shift (sales linked by shift_id, or by terminal+cashier+time range). */
  async getShiftStats(tenantId: string, shiftId: string): Promise<ShiftStats> {
    const shift = await loadShiftRow(this.db, tenantId, shiftId);
    if (!shift) {
      const err: any = new Error('Shift not found');
      err.statusCode = 404;
      throw err;
    }
    // A closed shift serves the figures stored when it closed, unchanged (WP-17b §6).
    const snap = shift.status === 'closed' ? parseSnapshot(shift.z_snapshot) : null;
    if (snap && (snap.source==='close'||snap.closing||snap.stats?.closingLayout===2) && !validClosing(snap,shift))
      throw Object.assign(Error('Saved cash breakdown unavailable.'),{statusCode:409,code:'INCOMPLETE_CLOSING'});
    if (snap?.stats) return snap.stats as ShiftStats;
    // A shift closed before 092 has no snapshot: its figures stay those it closed with (pre-F05 model), never recomputed.
    if (shift.status === 'closed') return computeLegacyShiftStats(this.db, tenantId, shift);
    return computeLiveShiftStats(this.db, tenantId, shift);
  }

  /** Corrections posted later that reverse documents of this shift ("originally reported / corrected since"). */
  async getCorrectionsSince(tenantId: string, shiftId: string) {
    const sales = await this.db.query(
      `SELECT m.id, m.sale_number AS number, m.grand_total AS amount, m.created_at AS "postedAt", m.shift_id AS "postedToShiftId",
              o.sale_number AS "reverses", m.correction_reason AS reason
       FROM shop_sales m JOIN shop_sales o ON o.id = m.reverses_id AND o.tenant_id = m.tenant_id
       WHERE m.tenant_id = $1 AND m.correction_status = 'reversal' AND m.original_shift_id = $2 ORDER BY m.created_at`,
      [tenantId, shiftId]
    );
    const returns = await this.db.query(
      `SELECT m.id, m.return_number AS number, m.total_return_amount AS amount, m.created_at AS "postedAt", m.shift_id AS "postedToShiftId",
              o.return_number AS "reverses", m.correction_reason AS reason
       FROM shop_sales_returns m JOIN shop_sales_returns o ON o.id = m.reverses_id AND o.tenant_id = m.tenant_id
       WHERE m.tenant_id = $1 AND m.correction_status = 'reversal' AND m.original_shift_id = $2 ORDER BY m.created_at`,
      [tenantId, shiftId]
    );
    return {
      shiftId,
      corrections: [
        ...sales.map((r: any) => ({ kind: 'sale', ...r, amount: parseFloat(r.amount) })),
        ...returns.map((r: any) => ({ kind: 'sales_return', ...r, amount: parseFloat(r.amount) })),
      ],
    };
  }

  /** Close shift: set closing_cash_expected, actual, variance; post accounting if variance; handover log; lock. */
  async closeShift(tenantId: string, shiftId: string, payload: CloseShiftPayload): Promise<CashierShift> {
    const shift = await this.getShiftById(tenantId, shiftId);
    if (!shift) {
      const err: any = new Error('Shift not found');
      err.statusCode = 404;
      throw err;
    }
    if (shift.status !== 'open') {
      const err: any = new Error('Shift is already closed');
      err.statusCode = 400;
      throw err;
    }

    return this.db.transaction(async (client: any) => {
      // The figures are computed inside the close transaction, with the shift row locked, and stored as the
      // shift's Z snapshot in the same transaction (WP-17b §6).
      const locked = await loadShiftRow(client, tenantId, shiftId, true);
      if (!locked || locked.status !== 'open') {
        const err: any = new Error('Shift is already closed');
        err.statusCode = 400;
        throw err;
      }
      const stats = await computeLiveShiftStats(client, tenantId, locked);
      const closingCashExpected = stats.expectedCash;
      const closingCashActual = payload.closingCashActual;
      const varianceAmount = closingCashActual - closingCashExpected;
      if (Math.abs(varianceAmount) >= 0.01 && !payload.varianceReason) {
        const err: any = new Error('Variance reason is required when there is a shortage or excess.');
        err.statusCode = 400;
        throw err;
      }

      const accounting = getAccountingService();
      if (varianceAmount < -0.01) {
        await accounting.postCashVariance(
          tenantId,
          { shiftId, type: 'shortage', amount: Math.abs(varianceAmount), reason: payload.varianceReason },
          client
        );
      } else if (varianceAmount > 0.01) {
        await accounting.postCashVariance(
          tenantId,
          { shiftId, type: 'overage', amount: varianceAmount, reason: payload.varianceReason },
          client
        );
      }

      const handoverAmount = payload.handoverAmount ?? closingCashActual;
      if (payload.handoverToUserId && handoverAmount >= 0) {
        await client.query(
          `INSERT INTO cash_handover_logs (tenant_id, shift_id, from_cashier_id, to_user_id, amount, notes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            tenantId,
            shiftId,
            shift.cashier_id,
            payload.handoverToUserId,
            handoverAmount,
            payload.varianceReason || null,
          ]
        );
      }

      const snapshot = {
        version: Z_SNAPSHOT_VERSION,
        source: 'close',
        stats,
        closing: {
          expected: closingCashExpected,
          actual: closingCashActual,
          variance: varianceAmount,
          varianceReason: payload.varianceReason || null,
          handedOverTo: payload.handoverToUserId || null,
        },
      };
      await client.query(
        `UPDATE cashier_shifts
         SET closing_cash_expected = $1, closing_cash_actual = $2, variance_amount = $3, variance_reason = $4,
             status = 'closed', handed_over_to = $5, closing_time = NOW(), updated_at = NOW(),
             z_snapshot = $8, z_snapshot_version = $9, z_snapshot_at = NOW()
         WHERE id = $6 AND tenant_id = $7`,
        [
          closingCashExpected,
          closingCashActual,
          varianceAmount,
          payload.varianceReason || null,
          payload.handoverToUserId || null,
          shiftId,
          tenantId,
          JSON.stringify(snapshot),
          Z_SNAPSHOT_VERSION,
        ]
      );

      const updated = await client.query(
        'SELECT * FROM cashier_shifts WHERE id = $1 AND tenant_id = $2',
        [shiftId, tenantId]
      );
      return publicShift(updated[0]) as CashierShift;
    });
  }

  /** List handover logs for a shift. */
  async listHandovers(tenantId: string, shiftId: string): Promise<any[]> {
    const rows = await this.db.query(
      `SELECT h.*, u_from.name as from_name, u_to.name as to_name
       FROM cash_handover_logs h
       LEFT JOIN users u_from ON u_from.id = h.from_cashier_id
       LEFT JOIN users u_to ON u_to.id = h.to_user_id
       WHERE h.tenant_id = $1 AND h.shift_id = $2
       ORDER BY h.recorded_at DESC`,
      [tenantId, shiftId]
    );
    return rows;
  }

  /** Admin: list shifts with optional filters. */
  async listShifts(
    tenantId: string,
    filters?: { status?: string; cashierId?: string; terminalId?: string; from?: string; to?: string; limit?: number }
  ): Promise<any[]> {
    let sql = `
      SELECT s.*, u.name as cashier_name, t.name as terminal_name, t.code as terminal_code, b.name as branch_name
      FROM cashier_shifts s
      LEFT JOIN users u ON u.id = s.cashier_id
      LEFT JOIN shop_terminals t ON t.id = s.terminal_id
      LEFT JOIN shop_branches b ON b.id = t.branch_id
      WHERE s.tenant_id = $1
    `;
    const params: any[] = [tenantId];
    let idx = 2;
    if (filters?.status) {
      sql += ` AND s.status = $${idx}`;
      params.push(filters.status);
      idx++;
    }
    if (filters?.cashierId) {
      sql += ` AND s.cashier_id = $${idx}`;
      params.push(filters.cashierId);
      idx++;
    }
    if (filters?.terminalId) {
      sql += ` AND s.terminal_id = $${idx}`;
      params.push(filters.terminalId);
      idx++;
    }
    if (filters?.from) {
      sql += ` AND s.opening_time >= $${idx}::timestamptz`;
      params.push(filters.from);
      idx++;
    }
    if (filters?.to) {
      sql += ` AND s.closing_time <= $${idx}::timestamptz`;
      params.push(filters.to);
      idx++;
    }
    sql += ' ORDER BY s.opening_time DESC';
    const limit = Math.min(filters?.limit ?? 50, 200);
    sql += ` LIMIT ${limit}`;
    return (await this.db.query(sql, params)).map((r: any) => publicShift(r));
  }

  /** Admin: reopen a closed shift (audit trail). */
  async reopenShift(tenantId: string, shiftId: string, adminUserId: string): Promise<CashierShift> {
    const shift = await this.getShiftById(tenantId, shiftId);
    if (!shift) {
      const err: any = new Error('Shift not found');
      err.statusCode = 404;
      throw err;
    }
    if (shift.status !== 'closed') {
      const err: any = new Error('Shift is not closed');
      err.statusCode = 400;
      throw err;
    }
    await this.db.transaction(async (client: any) => {
      const locked = await loadShiftRow(client, tenantId, shiftId, true);
      const snap = parseSnapshot(locked?.z_snapshot);
      if (snap && this.db.getType() === 'postgres') {
        // Reopening is the only thing that changes a Z; the figures it replaces stay in the audit log.
        await writeAudit(client, tenantId, {
          entity: 'cashier_shift', entityId: shiftId, action: 'shift_reopened',
          actor: { id: adminUserId, name: '', role: 'admin' }, before: { z_snapshot: snap },
          after: { summary: 'Shift reopened; its stored Z figures were cleared and are kept here' },
        });
      }
      const settled = await client.query(`SELECT 1 FROM shift_overage_settlements WHERE tenant_id = $1 AND shift_id = $2 LIMIT 1`, [tenantId, shiftId]);
      if (settled.length) {
        const err: any = new Error('A held offline sale was settled against this shift\'s overage, so the shift cannot be reopened.');
        err.statusCode = 409;
        throw err;
      }
      await getAccountingService().reverseCashVariance(tenantId, shiftId, client);
      await client.query(
        `UPDATE cashier_shifts
         SET status = 'open', closing_cash_expected = NULL, closing_cash_actual = NULL, variance_amount = NULL,
             variance_reason = NULL, handed_over_to = NULL, closing_time = NULL, reopened_by = $1, reopened_at = NOW(), updated_at = NOW(),
             z_snapshot = NULL, z_snapshot_version = NULL, z_snapshot_at = NULL
         WHERE id = $2 AND tenant_id = $3`,
        [adminUserId, shiftId, tenantId]
      );
    });
    const rows = await this.db.query('SELECT * FROM cashier_shifts WHERE id = $1 AND tenant_id = $2', [shiftId, tenantId]);
    return publicShift(rows[0]) as CashierShift;
  }

  /** Admin: variance summary and cashier performance (for dashboard). */
  async getAdminShiftSummary(tenantId: string, from?: string, to?: string): Promise<{
    openShifts: number;
    closedShifts: number;
    totalVarianceShortage: number;
    totalVarianceOverage: number;
    byCashier: { cashierId: string; cashierName: string; totalSales: number; transactionCount: number; varianceSum: number }[];
  }> {
    const openRows = await this.db.query(
      `SELECT COUNT(*) as c FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open' AND NOT restored_historical`,
      [tenantId]
    );
    const closedRows = await this.db.query(
      `SELECT COUNT(*) as c FROM cashier_shifts WHERE tenant_id = $1 AND status = 'closed'`,
      [tenantId]
    );
    let varianceSql = `
      SELECT COALESCE(SUM(CASE WHEN variance_amount < 0 THEN variance_amount ELSE 0 END), 0) as shortage,
             COALESCE(SUM(CASE WHEN variance_amount > 0 THEN variance_amount ELSE 0 END), 0) as overage
      FROM cashier_shifts WHERE tenant_id = $1 AND status = 'closed'
    `;
    const vParams: any[] = [tenantId];
    if (from) {
      varianceSql += ' AND closing_time >= $2::timestamptz';
      vParams.push(from);
    }
    if (to) {
      varianceSql += ` AND closing_time <= $${vParams.length + 1}::timestamptz`;
      vParams.push(to);
    }
    const varianceRows = await this.db.query(varianceSql, vParams);
    const totalVarianceShortage = Math.abs(parseFloat(varianceRows[0]?.shortage || 0));
    const totalVarianceOverage = parseFloat(varianceRows[0]?.overage || 0);

    const byCashierSql = `
      SELECT s.cashier_id, u.name as cashier_name,
             (SELECT COALESCE(SUM(ss.grand_total), 0) FROM shop_sales ss WHERE ss.tenant_id = s.tenant_id AND ss.user_id = s.cashier_id AND ss.status = 'Completed') as total_sales,
             (SELECT COUNT(*) FROM shop_sales ss WHERE ss.tenant_id = s.tenant_id AND ss.user_id = s.cashier_id AND ss.status = 'Completed' AND ss.correction_status IS DISTINCT FROM 'reversal') as tx_count,
             COALESCE(SUM(s.variance_amount), 0) as variance_sum
      FROM cashier_shifts s
      LEFT JOIN users u ON u.id = s.cashier_id
      WHERE s.tenant_id = $1 AND s.status = 'closed'
      GROUP BY s.cashier_id, u.name, s.tenant_id
    `;
    const byCashierRows = await this.db.query(byCashierSql, [tenantId]);
    const byCashier = (byCashierRows as any[]).map((r) => ({
      cashierId: r.cashier_id,
      cashierName: r.cashier_name || 'Unknown',
      totalSales: parseFloat(r.total_sales || 0),
      transactionCount: parseInt(r.tx_count || '0', 10),
      varianceSum: parseFloat(r.variance_sum || 0),
    }));

    return {
      openShifts: parseInt(openRows[0]?.c || '0', 10),
      closedShifts: parseInt(closedRows[0]?.c || '0', 10),
      totalVarianceShortage,
      totalVarianceOverage,
      byCashier,
    };
  }
}

let shiftServiceInstance: ShiftService | null = null;
export function getShiftService(): ShiftService {
  if (!shiftServiceInstance) shiftServiceInstance = new ShiftService();
  return shiftServiceInstance;
}
