/**
 * The shift figures as computed before `eb86472` (UAT F05/F08), kept only for closed shifts that have no stored
 * Z snapshot (closed before migration 092): their Z must stay exactly what it was when they closed. Every open shift
 * and every close since 092 uses computeLiveShiftStats in shiftService.ts. Do not change this file.
 */
import type { ShiftStats, ShiftCorrections } from './shiftService.js';

type Q = { query: (sql: string, params?: any[]) => Promise<any[]> };
const NOT_MIRROR = `correction_status IS DISTINCT FROM 'reversal'`;

function tenderBuckets() {
  return { paymentBreakdown: {} as Record<string, number>, cashCollected: 0, cardCollected: 0, bankTransfer: 0, mobileWallet: 0, creditSales: 0 };
}
type Buckets = ReturnType<typeof tenderBuckets>;
function addTender(b: Buckets, methodRaw: string, a: number) {
  const m = methodRaw.toLowerCase();
  b.paymentBreakdown[m] = (b.paymentBreakdown[m] || 0) + a;
  if (m === 'cash') b.cashCollected += a;
  else if (m === 'card' || m === 'card_collected') b.cardCollected += a;
  else if (m === 'bank' || m === 'bank transfer') b.bankTransfer += a;
  else if (m === 'mobile' || m === 'mobile wallet') b.mobileWallet += a;
  else if (m === 'credit') b.creditSales += a;
  else b.cashCollected += a;
}
function addSaleTenders(b: Buckets, s: any) {
  const details = Array.isArray(s.payment_details) ? s.payment_details : null;
  if (details && details.length > 0) {
    for (const p of details) addTender(b, p.method || p.type || 'Cash', parseFloat(p.amount || 0));
  } else {
    addTender(b, s.payment_method || 'Cash', parseFloat(s.grand_total || 0));
  }
}

/**
 * Live figures of a shift. Original activity only: sales linked by shift_id, or by terminal + cashier + time
 * window (older sales without shift_id). Correction mirrors never match the window; the ones attached to this
 * shift (explicit shift_id, WP-17b §R.1) are added on top and listed under `corrections`, which is present
 * only when there are any, so a shift without corrections gives exactly the figures it always did.
 */
export async function computeLegacyShiftStats(q: Q, tenantId: string, shift: any): Promise<ShiftStats> {
  const shiftId = shift.id;
  const closingTime = shift.closing_time || '9999-12-31T23:59:59.999Z';
  const window = [tenantId, shiftId, shift.terminal_id, shift.cashier_id, shift.opening_time, closingTime];
  const sales = await q.query(
    `SELECT id, grand_total, payment_method, payment_details
     FROM shop_sales
     WHERE tenant_id = $1 AND status = 'Completed' AND ${NOT_MIRROR}
       AND (
         shift_id = $2
         OR (terminal_id IS NOT DISTINCT FROM $3 AND user_id IS NOT DISTINCT FROM $4 AND created_at >= $5 AND created_at <= $6)
       )
     ORDER BY created_at ASC`,
    window
  );
  const grossSales = sales.reduce((sum: number, r: any) => sum + parseFloat(r.grand_total || 0), 0);
  const totalTransactions = sales.length;
  const totalItemsResult = await q.query(
    `SELECT COALESCE(SUM(si.quantity), 0) as qty
     FROM shop_sale_items si
     INNER JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = $1 AND s.status = 'Completed' AND s.${NOT_MIRROR}
       AND (s.shift_id = $2 OR (s.terminal_id IS NOT DISTINCT FROM $3 AND s.user_id IS NOT DISTINCT FROM $4 AND s.created_at >= $5 AND s.created_at <= $6))`,
    window
  );
  const totalItemsSold = parseInt(totalItemsResult[0]?.qty || '0', 10);

  const b = tenderBuckets();
  for (const s of sales as any[]) addSaleTenders(b, s);

  const refundRows = await q.query(
    `SELECT COUNT(*) as cnt, COALESCE(SUM(grand_total), 0) as total
     FROM shop_sales
     WHERE tenant_id = $1 AND status = 'Refunded' AND ${NOT_MIRROR}
       AND (shift_id = $2 OR (terminal_id IS NOT DISTINCT FROM $3 AND user_id IS NOT DISTINCT FROM $4 AND created_at >= $5 AND created_at <= $6))`,
    window
  );
  const totalRefundAmount = parseFloat(refundRows[0]?.total || 0);
  const refundCount = parseInt(refundRows[0]?.cnt || '0', 10);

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
      // Today's model counts a return in cash only through its sale's status, in the sale's own shift. When the
      // sale belongs to this shift, reversing the return already shows there; otherwise the cash coming back is
      // this shift's.
      const saleAt = m.sale_created_at ? new Date(m.sale_created_at).getTime() : NaN;
      const saleInShift =
        m.sale_shift_id === shiftId ||
        (m.sale_terminal_id === shift.terminal_id && m.sale_user_id === shift.cashier_id &&
          saleAt >= new Date(shift.opening_time).getTime() && saleAt <= new Date(closingTime).getTime());
      if (m.refund_method === 'CASH' && !saleInShift) returnCashBack += -parseFloat(m.total_return_amount || 0);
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

  const expectedCash =
    parseFloat(String(shift.opening_cash || 0)) +
    b.cashCollected -
    totalRefundAmount -
    pettyCashUsed +
    returnCashBack;

  const stats: ShiftStats = {
    totalSales,
    totalTransactions,
    averageBillValue: totalTransactions > 0 ? grossSales / totalTransactions : 0,
    totalItemsSold,
    paymentBreakdown: Object.entries(b.paymentBreakdown).map(([method, amount]) => ({ method, amount })),
    cashCollected: b.cashCollected,
    cardCollected: b.cardCollected,
    bankTransfer: b.bankTransfer,
    mobileWallet: b.mobileWallet,
    creditSales: b.creditSales,
    totalRefundAmount,
    refundCount,
    pettyCashUsed,
    shiftExpenses,
    expectedCash,
  };
  if (corrections) stats.corrections = corrections;
  return stats;
}

