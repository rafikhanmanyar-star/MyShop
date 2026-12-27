/** Helpers shared by the correction adapters. */
import { getAccountingService } from '../../accountingService.js';
import { COA } from '../../../constants/accountCodes.js';
import { AdapterContext, CorrectionBlocked, CorrectionInputError, num, round2 } from '../types.js';

export async function coreAccounts(tx: any, tenantId: string) {
  const a = getAccountingService();
  return {
    inventory: await a.getOrCreateAccountByCode(tenantId, COA.MERCHANDISE_INVENTORY, 'Merchandise Inventory', 'Asset', tx),
    payables: await a.getOrCreateAccountByCode(tenantId, COA.TRADE_PAYABLES, 'Trade Payables (Suppliers)', 'Liability', tx),
    cogs: await a.getOrCreateAccountByCode(tenantId, COA.COST_OF_GOODS_SOLD, 'Cost of Goods Sold', 'Expense', tx),
    receivables: await a.getOrCreateAccountByCode(tenantId, COA.TRADE_RECEIVABLES, 'Trade Receivables', 'Asset', tx),
  };
}

/** Values every corrected original / mirror carries (who, why, approval, request). */
export function correctionMeta(ctx: AdapterContext) {
  return {
    reason: ctx.reason,
    by: ctx.actor.id,
    approvedBy: ctx.approver?.id ?? null,
    approvedAt: ctx.approver ? new Date().toISOString() : null,
    requestId: ctx.requestId,
  };
}

/** The shared eligibility rules for any original (plan §5 "rules that apply to every kind"). */
export function assertCorrectable(
  row: { correction_status?: string | null; reverses_id?: string | null; sign_exempt_legacy?: boolean | null },
  what: string
): void {
  if (row.reverses_id || row.correction_status === 'reversal') {
    throw new CorrectionBlocked({ code: 'IS_REVERSAL', text: `${what} is itself a reversal and cannot be corrected.` });
  }
  if (row.correction_status === 'reversed') {
    throw new CorrectionBlocked({ code: 'ALREADY_REVERSED', text: `${what} has already been reversed.` });
  }
  if (row.correction_status === 'corrected') {
    throw new CorrectionBlocked({ code: 'ALREADY_CORRECTED', text: `${what} has already been corrected; correct the newer version instead.` });
  }
  if (row.sign_exempt_legacy) {
    throw new CorrectionBlocked({
      code: 'LEGACY_VALUES',
      text: `${what} was recorded with values today's rules do not allow (a negative or invalid amount). It cannot be corrected automatically.`,
    });
  }
}

/**
 * Run a service's own posting for the corrected entry. Its validation messages (plain Errors, e.g. "Amount for
 * bill PB-1 is more than its open balance") become a 400 the dialog shows; database errors pass through.
 */
export async function asInputError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof Error && e.constructor === Error && !(e as any).code && !(e as any).statusCode) {
      throw new CorrectionInputError(e.message, 'INVALID_EDIT', 400);
    }
    throw e;
  }
}

export function notFound(what: string): CorrectionInputError {
  return new CorrectionInputError(`${what} not found.`, 'NOT_FOUND', 404);
}

/** Open balance the shop owes a supplier (Σ balance_due of posted bills), inside the transaction. */
export async function supplierOpenBalance(tx: any, tenantId: string, supplierId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(balance_due), 0) AS b FROM purchase_bills WHERE tenant_id = $1 AND supplier_id = $2 AND is_posted = TRUE`,
    [tenantId, supplierId]
  );
  return round2(num(r[0]?.b));
}

/** Payment amounts of a supplier not applied to any bill (supplier credit). */
export async function supplierUnapplied(tx: any, tenantId: string, supplierId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE tenant_id = $1 AND supplier_id = $2), 0)
          - COALESCE((SELECT SUM(pbp.amount) FROM purchase_bill_payments pbp
                      JOIN supplier_payments sp ON sp.id = pbp.supplier_payment_id AND sp.tenant_id = pbp.tenant_id
                      WHERE pbp.tenant_id = $1 AND sp.supplier_id = $2), 0) AS u`,
    [tenantId, supplierId]
  );
  return round2(num(r[0]?.u));
}

export function ymd(v: unknown): string {
  if (!v) return '';
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}
