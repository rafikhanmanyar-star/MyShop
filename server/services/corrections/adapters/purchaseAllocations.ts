/**
 * Supplier payment ↔ bill applications (purchase_bill_payments). Un-applying never deletes a row: a linked
 * negative row cancels it (plan §5.3/§5.4). Payments themselves (and their cash/GL) are untouched here.
 */
import { getProcurementService } from '../../procurementService.js';
import { AdapterContext, num, round2 } from '../types.js';

export interface ActiveAllocation {
  allocationId: string;
  paymentId: string;
  billId: string;
  reference: string;
  amount: number;
}

/** Positive allocation rows not yet cancelled, for a bill or for a payment. */
export async function activeAllocations(
  tx: any,
  tenantId: string,
  by: { billId?: string; paymentId?: string }
): Promise<ActiveAllocation[]> {
  const col = by.billId ? 'pbp.purchase_bill_id' : 'pbp.supplier_payment_id';
  const rows = await tx.query(
    `SELECT pbp.id, pbp.supplier_payment_id, pbp.purchase_bill_id, pbp.amount, sp.reference, pb.bill_number
     FROM purchase_bill_payments pbp
     JOIN supplier_payments sp ON sp.id = pbp.supplier_payment_id AND sp.tenant_id = pbp.tenant_id
     JOIN purchase_bills pb ON pb.id = pbp.purchase_bill_id AND pb.tenant_id = pbp.tenant_id
     WHERE pbp.tenant_id = $1 AND ${col} = $2 AND pbp.reverses_id IS NULL AND pbp.amount > 0
       AND NOT EXISTS (SELECT 1 FROM purchase_bill_payments r WHERE r.tenant_id = pbp.tenant_id AND r.reverses_id = pbp.id)
     ORDER BY pbp.created_at ASC, pbp.id ASC
     FOR UPDATE OF pbp`,
    [tenantId, by.billId ?? by.paymentId]
  );
  return rows.map((r: any) => ({
    allocationId: r.id,
    paymentId: r.supplier_payment_id,
    billId: r.purchase_bill_id,
    reference: r.reference || `payment of ${round2(num(r.amount)).toFixed(2)}`,
    amount: round2(num(r.amount)),
    billNumber: r.bill_number,
  })) as ActiveAllocation[];
}

async function cancelAllocation(tx: any, tenantId: string, a: ActiveAllocation): Promise<void> {
  await tx.query(
    `INSERT INTO purchase_bill_payments (tenant_id, purchase_bill_id, supplier_payment_id, amount, reverses_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [tenantId, a.billId, a.paymentId, -a.amount, a.allocationId]
  );
}

/** Un-apply every payment applied to a bill that is being reversed (its balance is set by the caller). */
export async function unapplyBillAllocations(
  ctx: AdapterContext,
  billId: string,
  _billNumber: string
): Promise<{ total: number; rows: ActiveAllocation[] }> {
  const rows = await activeAllocations(ctx.tx, ctx.tenantId, { billId });
  for (const a of rows) await cancelAllocation(ctx.tx, ctx.tenantId, a);
  return { total: round2(rows.reduce((s, a) => s + a.amount, 0)), rows };
}

/** Un-apply a payment from every bill it paid, restoring each bill's open balance and status. */
export async function unapplyPaymentAllocations(
  ctx: AdapterContext,
  paymentId: string
): Promise<ActiveAllocation[]> {
  const { tx, tenantId } = ctx;
  const rows = await activeAllocations(tx, tenantId, { paymentId });
  const billIds: string[] = [];
  for (const a of rows) {
    await cancelAllocation(tx, tenantId, a);
    // A bill that was itself reversed already had this payment un-applied; only live bills get it back.
    await tx.query(
      `UPDATE purchase_bills SET paid_amount = paid_amount - $1, balance_due = balance_due + $1, updated_at = NOW()
       WHERE tenant_id = $2 AND id = $3`,
      [a.amount, tenantId, a.billId]
    );
    billIds.push(a.billId);
  }
  await getProcurementService().recalcPostedBillPaymentStatuses(tx, tenantId, billIds);
  return rows;
}

/** Edit of a bill: apply the payments un-applied from the original to the corrected bill, up to its balance. */
export async function reapplyToBill(ctx: AdapterContext, rows: ActiveAllocation[], newBillId: string, _newNumber: string): Promise<void> {
  const { tx, tenantId } = ctx;
  const b = await tx.query(`SELECT balance_due FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, newBillId]);
  let open = round2(num(b[0]?.balance_due));
  for (const a of rows) {
    if (open <= 0) break;
    const amt = round2(Math.min(open, a.amount));
    await tx.query(
      `INSERT INTO purchase_bill_payments (tenant_id, purchase_bill_id, supplier_payment_id, amount) VALUES ($1, $2, $3, $4)`,
      [tenantId, newBillId, a.paymentId, amt]
    );
    await tx.query(
      `UPDATE purchase_bills SET paid_amount = paid_amount + $1, balance_due = balance_due - $1, updated_at = NOW() WHERE tenant_id = $2 AND id = $3`,
      [amt, tenantId, newBillId]
    );
    open = round2(open - amt);
  }
  await getProcurementService().recalcPostedBillPaymentStatuses(tx, tenantId, [newBillId]);
}
