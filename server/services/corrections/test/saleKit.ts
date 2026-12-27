/**
 * WP-17b test helpers (throwaway PostgreSQL only): a counter with shifts, sales and returns through the real
 * services, and a full snapshot of every figure a sale or return correction can touch.
 */
import type { Shop } from './kit.js';

let saleSeq = 0;

/** A branch and terminal for the shop (createShop has none). */
export async function terminal(db: any, s: Shop): Promise<string> {
  const b = await db.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, 'Main', $2) RETURNING id`, [s.tenantId, `B-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`]);
  const t = await db.query(`INSERT INTO shop_terminals (tenant_id, branch_id, name, code) VALUES ($1, $2, 'Counter 1', $3) RETURNING id`, [s.tenantId, b[0].id, `T-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`]);
  return t[0].id;
}

export interface SellOpts {
  shiftId?: string | null;
  terminalId?: string | null;
  customerId?: string | null;
  /** Tenders; default: one exact cash tender into the shop's cash drawer. */
  pay?: { method: string; amount: number; bankAccountId?: string }[];
  paymentMethod?: string;
  userId?: string;
  branchId?: string | null;
}

export async function sellLines(shop: any, s: Shop, lines: [string, number, number][], o: SellOpts = {}): Promise<string> {
  saleSeq += 1;
  const total = lines.reduce((a, [, q, p]) => a + q * p, 0);
  const pay = o.pay ?? [{ method: 'Cash', amount: total, bankAccountId: s.cashId }];
  const paid = pay.reduce((a, p) => a + p.amount, 0);
  const userId = o.userId ?? s.cashier;
  // Cash goes through the seller's open drawer (UAT F11): open a till shift for them when none is given or open.
  const cash = pay.some((p) => String(p.method).toLowerCase() === 'cash' || p.bankAccountId === s.cashId);
  if (cash && !o.shiftId) await ensureOpenShift(null, s, userId);
  const r = await shop.createSale(s.tenantId, {
    saleNumber: `SALE-17B-${Date.now()}-${saleSeq}`,
    userId,
    userRole: userId === s.owner ? 'admin' : 'pos_cashier',
    customerId: o.customerId ?? null,
    subtotal: total, taxTotal: 0, discountTotal: 0, grandTotal: total, totalPaid: paid, changeDue: Math.max(0, paid - total),
    paymentMethod: o.paymentMethod ?? pay[0].method,
    paymentDetails: pay,
    terminalId: o.terminalId ?? null,
    branchId: o.branchId ?? null,
    shiftId: o.shiftId ?? null,
    items: lines.map(([productId, quantity, unitPrice]) => ({ productId, quantity, unitPrice, taxAmount: 0, discountAmount: 0, subtotal: quantity * unitPrice })),
  });
  return r.id as string;
}

export async function returnLines(
  returns: any, db: any, s: Shop, saleId: string, refundMethod: 'CASH' | 'BANK' | 'WALLET' | 'ADJUSTMENT', lines: [string, number][], type: 'FULL' | 'PARTIAL', bankAccountId?: string
): Promise<string> {
  const items = [];
  for (const [productId, quantity] of lines) {
    const line = (await db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1 AND product_id = $2 AND reverses_id IS NULL`, [saleId, productId]))[0].id;
    items.push({ saleLineItemId: line, quantity });
  }
  // A cash refund is paid from the cashier's open drawer (UAT F10): open a till shift for it when there is none.
  if (refundMethod === 'CASH') await ensureOpenShift(db, s, s.cashier);
  const r = await returns.createReturn(s.tenantId, { originalSaleId: saleId, returnType: type, refundMethod, bankAccountId: bankAccountId ?? null, items, userId: s.cashier, userRole: 'pos_cashier' });
  return r.id as string;
}

/**
 * A split cash + khata sale as the code before UAT F16 recorded it (it now refuses one): posted as a cash sale (the
 * khata part went to Cash on Hand, no khata debit), with the split tenders on the sale. For refusal tests only.
 */
export async function legacySplitKhataSale(shop: any, db: any, s: Shop, productId: string, price = 150, cashPart = 50): Promise<string> {
  const id = await sellLines(shop, s, [[productId, 1, price]]);
  const details = [{ method: 'Cash', amount: cashPart, bankAccountId: s.cashId }, { method: 'Khata / Credit', amount: price - cashPart }];
  await db.query(`UPDATE shop_sales SET payment_method = 'Multiple', customer_id = $1, payment_details = $2::jsonb WHERE id = $3`, [s.customerId, JSON.stringify(details), id]);
  return id;
}

/** The user's open shift, or a new one (opening cash 0) on a counter of its own. */
export async function ensureOpenShift(dbIn: any, s: Shop, userId: string): Promise<string> {
  const db = dbIn ?? (await import('../../databaseService.js')).getDatabaseService();
  const open = await db.query(`SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND cashier_id = $2 AND status = 'open' LIMIT 1`, [s.tenantId, userId]);
  if (open.length) return open[0].id;
  const t = await terminal(db, s);
  const { getShiftService } = await import('../../shiftService.js');
  return (await getShiftService().startShift(s.tenantId, userId, t, 0)).id;
}

const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 1000) / 1000;

/** Every figure a sale or return correction can touch, for before/after comparisons. */
export async function figures(db: any, s: Shop) {
  const one = async (sql: string, p: any[] = [s.tenantId]) => (await db.query(sql, p))[0];
  const gl = async (code: string) =>
    n((await one(`SELECT COALESCE(SUM(le.debit), 0) - COALESCE(SUM(le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id WHERE le.tenant_id = $1 AND a.code = $2`, [s.tenantId, code])).v);
  return {
    onHand: n((await one(`SELECT COALESCE(SUM(quantity_on_hand), 0) AS v FROM shop_inventory WHERE tenant_id = $1`)).v),
    batches: n((await one(`SELECT COALESCE(SUM(quantity_remaining), 0) AS v FROM inventory_batches WHERE tenant_id = $1`)).v),
    batchValue: n((await one(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0) AS v FROM inventory_batches WHERE tenant_id = $1`)).v),
    cash: n((await one(`SELECT balance AS v FROM shop_bank_accounts WHERE id = $1`, [s.cashId])).v),
    bank: n((await one(`SELECT balance AS v FROM shop_bank_accounts WHERE id = $1`, [s.bankId])).v),
    khata: n((await one(`SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS v FROM khata_ledger WHERE tenant_id = $1`)).v),
    loyalty: n((await one(`SELECT COALESCE(SUM(points_balance), 0) AS v FROM shop_loyalty_members WHERE tenant_id = $1`)).v),
    gl: { sales: await gl('41001'), returns: await gl('42001'), cogs: await gl('51001'), inventory: await gl('11301'), cash: await gl('11101'), bank: await gl('11102'), ar: await gl('11201'), advances: await gl('11202') },
  };
}

export async function rowCounts(db: any, tenantId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ['shop_sales', 'shop_sale_items', 'shop_sales_returns', 'shop_sales_return_items', 'khata_ledger', 'journal_entries', 'ledger_entries',
    'shop_inventory_movements', 'inventory_batches', 'cogs_adjustments', 'audit_log', 'correction_requests', 'document_counters']) {
    out[t] = (await db.query(`SELECT COUNT(*)::int AS c FROM ${t} WHERE tenant_id = $1`, [tenantId]))[0].c;
  }
  out.batchQty = Number((await db.query(`SELECT COALESCE(SUM(quantity_remaining), 0) AS q FROM inventory_batches WHERE tenant_id = $1`, [tenantId]))[0].q);
  out.bankSum = Number((await db.query(`SELECT COALESCE(SUM(balance), 0) AS q FROM shop_bank_accounts WHERE tenant_id = $1`, [tenantId]))[0].q);
  out.snapshots = (await db.query(`SELECT COUNT(*)::int AS c FROM cashier_shifts WHERE tenant_id = $1 AND z_snapshot IS NOT NULL`, [tenantId]))[0].c;
  return out;
}
