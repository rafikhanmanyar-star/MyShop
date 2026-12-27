/**
 * Test kit for the WP-17 PostgreSQL integration tests (throwaway databases only — never production/staging).
 * Seeds through the real services (purchase bills, sales, payments, expenses, khata) and checks the books.
 */
import bcrypt from 'bcryptjs';
import { expect } from 'vitest';

export const PASSWORD = 'Uat!2345';
const FUTURE = '2099-12-31';

export interface Shop {
  tenantId: string;
  owner: string;
  accountant: string;
  cashier: string;
  cashier2: string;
  warehouseId: string;
  cashId: string;
  bankId: string;
  vendorId: string;
  vendor2Id: string;
  customerId: string;
  product: (name: string, cost?: number) => Promise<string>;
}

export async function services() {
  const dbm = await import('../../databaseService.js');
  const db = dbm.getDatabaseService();
  await dbm.ensureStorageTimezone(); // as the server does after migrations (utils/storageTime.ts)
  return {
    db,
    procurement: (await import('../../procurementService.js')).getProcurementService(),
    shop: (await import('../../shopService.js')).getShopService(),
    expenses: (await import('../../expenseService.js')).getExpenseService(),
    khata: (await import('../../khataService.js')).getKhataService(),
    accounting: (await import('../../accountingService.js')).getAccountingService(),
    engine: await import('../engine.js'),
    requests: await import('../requests.js'),
    settings: (await import('../../settingsService.js')).getSettingsService(),
    returns: (await import('../../salesReturnService.js')).getSalesReturnService(),
    shifts: (await import('../../shiftService.js')).getShiftService(),
  };
}

export async function createShop(db: any, prefix: string): Promise<Shop> {
  const tenantId = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await db.query(`INSERT INTO tenants (id, name, email) VALUES ($1, 'WP-17 IT', $2)`, [tenantId, `${tenantId}@example.invalid`]);
  const hash = await bcrypt.hash(PASSWORD, 4);
  const user = async (suffix: string, name: string, role: string) => {
    const id = `${tenantId}-${suffix}`;
    await db.query(`INSERT INTO users (id, tenant_id, username, name, role, password) VALUES ($1, $2, $3, $4, $5, $6)`, [
      id, tenantId, `${suffix}-${tenantId}`, name, role, hash,
    ]);
    return id;
  };
  const owner = await user('owner', 'Karim', 'admin');
  const accountant = await user('acct', 'Sana', 'accountant');
  const cashier = await user('cash', 'Bilal', 'pos_cashier');
  const cashier2 = await user('cash2', 'Hina', 'pos_cashier');
  const wh = await db.query(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, 'Main Store', 'MAIN', TRUE) RETURNING id`, [tenantId]);
  const { getAccountingService } = await import('../../accountingService.js');
  const acc = getAccountingService();
  const cashAcc = await acc.getOrCreateAccountByCode(tenantId, '11101', 'Cash on Hand', 'Asset');
  const bankAcc = await acc.getOrCreateAccountByCode(tenantId, '11102', 'Main Bank Account', 'Asset');
  const cash = await db.query(
    `INSERT INTO shop_bank_accounts (tenant_id, name, account_type, is_active, balance, chart_account_id) VALUES ($1, 'Cash drawer', 'Cash', TRUE, 50000, $2) RETURNING id`,
    [tenantId, cashAcc]
  );
  const bank = await db.query(
    `INSERT INTO shop_bank_accounts (tenant_id, name, account_type, is_active, balance, chart_account_id) VALUES ($1, 'HBL', 'Bank', TRUE, 200000, $2) RETURNING id`,
    [tenantId, bankAcc]
  );
  const v = await db.query(`INSERT INTO shop_vendors (tenant_id, name) VALUES ($1, 'Al-Noor Traders') RETURNING id`, [tenantId]);
  const v2 = await db.query(`INSERT INTO shop_vendors (tenant_id, name) VALUES ($1, 'Metro Wholesale') RETURNING id`, [tenantId]);
  const customerId = `${tenantId}-cust`;
  await db.query(`INSERT INTO contacts (id, tenant_id, name, type) VALUES ($1, $2, 'Ahmed Khan', 'Customer')`, [customerId, tenantId]);
  let n = 0;
  const product = async (name: string, cost = 100) => {
    n += 1;
    const r = await db.query(
      `INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tenantId, name, `${tenantId}-P${n}`, cost * 1.5, cost]
    );
    return r[0].id as string;
  };
  return {
    tenantId, owner, accountant, cashier, cashier2, warehouseId: wh[0].id, cashId: cash[0].id, bankId: bank[0].id,
    vendorId: v[0].id, vendor2Id: v2[0].id, customerId, product,
  };
}

export async function dropShop(db: any, s: Shop | undefined): Promise<void> {
  if (s) await db.query(`DELETE FROM tenants WHERE id = $1`, [s.tenantId]);
}

let billSeq = 0;
/** A posted purchase bill through ProcurementService.createPurchaseBill (tax = 5% of line value when tax=true). */
export async function purchase(
  procurement: any,
  s: Shop,
  lines: { productId: string; qty: number; cost: number; tax?: number; expiry?: string }[],
  opts: { paid?: 'Paid' | 'Partial'; paidAmount?: number; supplierId?: string; warehouseId?: string } = {}
): Promise<string> {
  billSeq += 1;
  const items = lines.map((l) => ({
    productId: l.productId, quantity: l.qty, unitCost: l.cost, taxAmount: l.tax ?? 0, subtotal: l.qty * l.cost, expiryDate: l.expiry ?? FUTURE,
  }));
  const subtotal = items.reduce((a, i) => a + i.subtotal, 0);
  const taxTotal = items.reduce((a, i) => a + i.taxAmount, 0);
  return procurement.createPurchaseBill(s.tenantId, {
    supplierId: opts.supplierId ?? s.vendorId,
    billNumber: `PB-${billSeq}`,
    billDate: new Date().toISOString().slice(0, 10),
    items, subtotal, taxTotal, totalAmount: subtotal + taxTotal,
    paymentStatus: opts.paid ?? 'Credit',
    paidAmount: opts.paidAmount,
    bankAccountId: opts.paid ? s.bankId : undefined,
    userId: s.owner,
    ...(opts.warehouseId ? { warehouseId: opts.warehouseId } : {}),
  });
}

let saleSeq = 0;
export async function sell(shop: any, s: Shop, productId: string, qty: number, price = 150, method = 'Cash', customerId?: string) {
  saleSeq += 1;
  const total = qty * price;
  if (method === 'Cash') {
    const { ensureOpenShift } = await import('./saleKit.js');
    await ensureOpenShift(null, s, s.cashier);
  }
  return shop.createSale(s.tenantId, {
    userRole: 'pos_cashier',
    saleNumber: `SALE-${Date.now()}-${saleSeq}`,
    userId: s.cashier,
    customerId: customerId ?? null,
    subtotal: total, taxTotal: 0, discountTotal: 0, grandTotal: total, totalPaid: total, changeDue: 0,
    paymentMethod: method,
    paymentDetails: [{ method, amount: total, bankAccountId: method === 'Cash' ? s.cashId : undefined }],
    items: [{ productId, quantity: qty, unitPrice: price, taxAmount: 0, discountAmount: 0, subtotal: total }],
  });
}

export const user = (s: Shop, who: 'owner' | 'accountant' | 'cashier' | 'cashier2') => ({
  userId: s[who],
  role: who === 'owner' ? 'admin' : who === 'accountant' ? 'accountant' : 'pos_cashier',
  terminalId: null,
  // As the corrections route sets it from req.socket.remoteAddress: tests call from this computer.
  remoteAddress: '127.0.0.1',
});

let keySeq = 0;
export const key = () => `it-key-${Date.now()}-${++keySeq}-${Math.random().toString(36).slice(2, 8)}`;

/** Preview then submit with the preview's hash, as the dialog does. */
export async function correct(engine: any, s: Shop, who: Parameters<typeof user>[1], entity: string, id: string, action: 'reverse' | 'edit', extra: Record<string, unknown> = {}) {
  const u = user(s, who);
  // UAT F12: a cash-moving correction names its drawer. Default as a counter would: the corrector's own open shift, else
  // the only open shift (owner), else the safe with a note (owner). A non-cash correction ignores it.
  if (extra.cashSource === undefined) extra = { ...extra, cashSource: await defaultCashSource(s, u.userId, u.role) };
  const p = await engine.previewCorrection(s.tenantId, u, { entity, id, action, edited: extra.edited, cashSource: extra.cashSource as any });
  expect(p.blocking, JSON.stringify(p.blocking)).toEqual([]);
  const r = await engine.submitCorrection(s.tenantId, u, {
    entity, id, action, reason: 'Wrong entry, test correction', idempotencyKey: key(), previewHash: p.previewHash, ...extra,
  });
  return { preview: p, result: r };
}

/** The cash source a counter would use for this user's correction (see correct()). */
export async function cashSourceFor(s: Shop, who: 'owner' | 'accountant' | 'cashier' | 'cashier2') {
  const u = user(s, who);
  return defaultCashSource(s, u.userId, u.role);
}

async function defaultCashSource(s: Shop, userId: string, role: string) {
  const db = (await import('../../databaseService.js')).getDatabaseService();
  const open = await db.query(`SELECT id, cashier_id FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open' ORDER BY opening_time`, [s.tenantId]);
  const own = open.filter((r: any) => r.cashier_id === userId);
  if (own.length === 1) return { shiftId: own[0].id };
  if (role === 'admin' && open.length === 1) return { shiftId: open[0].id };
  if (role === 'admin') return { safe: true, note: 'test: no drawer open' };
  return null;
}

const n2 = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;

export async function accountNet(db: any, tenantId: string, code: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(le.debit), 0) - COALESCE(SUM(le.credit), 0) AS n FROM ledger_entries le
     JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id WHERE le.tenant_id = $1 AND a.code = $2`,
    [tenantId, code]
  );
  return n2(r[0]?.n);
}

/**
 * Books check after every scenario (plan §12): every journal balances; stock = Σ batches = Σ movements per
 * product/warehouse; payables GL = bills − payments and each supplier's open balance − credit agrees; khata
 * balances = receivables GL; GL inventory − batch value = Σ of each bill's inventory debit not in batch cost.
 */
export async function assertBooks(db: any, tenantId: string): Promise<void> {
  const unbalanced = await db.query(
    `SELECT journal_entry_id, SUM(debit) - SUM(credit) AS d FROM ledger_entries WHERE tenant_id = $1
     GROUP BY journal_entry_id HAVING ABS(SUM(debit) - SUM(credit)) >= 0.005`,
    [tenantId]
  );
  expect(unbalanced, 'every journal balances').toEqual([]);

  const stock = await db.query(
    `SELECT i.product_id, i.warehouse_id, i.quantity_on_hand AS oh,
            COALESCE((SELECT SUM(quantity_remaining) FROM inventory_batches b WHERE b.tenant_id = i.tenant_id AND b.product_id = i.product_id AND b.warehouse_id = i.warehouse_id), 0) AS batches,
            COALESCE((SELECT SUM(quantity) FROM shop_inventory_movements m WHERE m.tenant_id = i.tenant_id AND m.product_id = i.product_id AND m.warehouse_id = i.warehouse_id), 0) AS moves
     FROM shop_inventory i WHERE i.tenant_id = $1`,
    [tenantId]
  );
  for (const r of stock) {
    expect(Number(r.oh), `on hand = batches (${r.product_id})`).toBeCloseTo(Number(r.batches), 3);
    expect(Number(r.oh), `on hand = movements (${r.product_id})`).toBeCloseTo(Number(r.moves), 3);
    expect(Number(r.oh), 'never negative').toBeGreaterThanOrEqual(0);
  }

  const ap = await db.query(
    `SELECT (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_bills WHERE tenant_id = $1 AND is_posted = TRUE) AS bills,
            (SELECT COALESCE(SUM(amount), 0) FROM supplier_payments WHERE tenant_id = $1) AS pays,
            (SELECT COALESCE(SUM(balance_due), 0) FROM purchase_bills WHERE tenant_id = $1 AND is_posted = TRUE) AS open,
            (SELECT COALESCE(SUM(amount), 0) FROM purchase_bill_payments WHERE tenant_id = $1) AS applied`,
    [tenantId]
  );
  const payablesGl = -(await accountNet(db, tenantId, '21101'));
  const expensesOnAp = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS a FROM expenses WHERE tenant_id = $1 AND payment_method = 'OTHER'`,
    [tenantId]
  );
  expect(payablesGl, 'payables GL = bills − payments (+ expenses on credit)').toBeCloseTo(
    n2(ap[0].bills) - n2(ap[0].pays) + n2(expensesOnAp[0].a),
    2
  );
  const unapplied = n2(ap[0].pays) - n2(ap[0].applied);
  expect(n2(ap[0].open) - unapplied, 'open balances − supplier credit = bills − payments').toBeCloseTo(n2(ap[0].bills) - n2(ap[0].pays), 2);

  const kh = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS b FROM khata_ledger WHERE tenant_id = $1`,
    [tenantId]
  );
  expect(await accountNet(db, tenantId, '11201'), 'receivables GL = khata balance').toBeCloseTo(n2(kh[0].b), 2);

  // COGS: the GL = each sale line's cost at the time − returns at that cost + bill-correction adjustments
  // (the sale-line profit reports read the same three, so they agree with the GL).
  const cogs = await db.query(
    `SELECT (SELECT COALESCE(SUM(quantity * unit_cost_at_sale), 0) FROM shop_sale_items WHERE tenant_id = $1) AS sold,
            (SELECT COALESCE(SUM(ri.quantity * osi.unit_cost_at_sale), 0) FROM shop_sales_return_items ri
               JOIN shop_sale_items osi ON osi.id = ri.sale_line_item_id AND osi.tenant_id = ri.tenant_id WHERE ri.tenant_id = $1) AS returned,
            (SELECT COALESCE(SUM(amount), 0) FROM cogs_adjustments WHERE tenant_id = $1) AS adjusted,
            (SELECT COALESCE(SUM(quantity), 0) FROM shop_sale_items WHERE tenant_id = $1) AS units`,
    [tenantId]
  );
  // Pre-existing: a sale taken from two batches stores its weighted unit cost to 2 decimals while its journal
  // uses the unrounded cost, so the two may differ by up to half a paisa per unit sold (never from a correction).
  const cogsGap = Math.abs(await accountNet(db, tenantId, '51001') - (n2(cogs[0].sold) - n2(cogs[0].returned) + n2(cogs[0].adjusted)));
  expect(cogsGap, 'COGS GL = sale-line cost − returns + correction adjustments').toBeLessThanOrEqual(0.005 * Number(cogs[0].units) + 0.005);

  const inv = await db.query(
    `SELECT COALESCE(SUM(quantity_remaining * cost_price), 0) AS v FROM inventory_batches WHERE tenant_id = $1`,
    [tenantId]
  );
  const taxPart = await db.query(
    `SELECT COALESCE(SUM(pb.total_amount - COALESCE((SELECT SUM(quantity * unit_cost) FROM purchase_bill_items i WHERE i.tenant_id = pb.tenant_id AND i.purchase_bill_id = pb.id), 0)), 0) AS t
     FROM purchase_bills pb WHERE pb.tenant_id = $1 AND pb.is_posted = TRUE`,
    [tenantId]
  );
  expect(await accountNet(db, tenantId, '11301'), 'GL inventory − batch value = bills\' non-stock part').toBeCloseTo(n2(inv[0].v) + n2(taxPart[0].t), 1);
}

/** Row snapshot of posted originals, ignoring the columns a correction is allowed to set. */
export async function snapshot(db: any, table: string, ids: string[]): Promise<any[]> {
  const rows = await db.query(`SELECT * FROM ${table} WHERE id = ANY($1::text[]) ORDER BY id`, [ids]);
  const skip = new Set([
    'correction_status', 'reversed_by_id', 'corrected_to_id', 'correction_reason', 'corrected_by', 'approved_by', 'approved_at',
    'correction_request_id', 'updated_at', 'status', 'paid_amount', 'balance_due',
  ]);
  return rows.map((r: any) => Object.fromEntries(Object.entries(r).filter(([k]) => !skip.has(k))));
}

export async function counts(db: any, tenantId: string): Promise<Record<string, number>> {
  const tables = ['purchase_bills', 'purchase_bill_items', 'purchase_bill_payments', 'supplier_payments', 'expenses', 'khata_ledger',
    'journal_entries', 'ledger_entries', 'shop_inventory_movements', 'audit_log', 'correction_requests', 'document_counters'];
  const out: Record<string, number> = {};
  for (const t of tables) {
    const r = await db.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [tenantId]);
    out[t] = r[0].n;
  }
  const b = await db.query(`SELECT COALESCE(SUM(quantity_remaining), 0) AS q FROM inventory_batches WHERE tenant_id = $1`, [tenantId]);
  out.batch_qty = Number(b[0].q);
  const c = await db.query(`SELECT COALESCE(SUM(next_value), 0)::int AS n FROM document_counters WHERE tenant_id = $1`, [tenantId]);
  out.counter_sum = c[0].n;
  return out;
}

// Synthetic authorization only. Restrict the test mapping to IDs from this fixture.
export async function mapSyntheticExpenses(S:any,id:string){
  await S.expenses.ensureDefaultCategories(id)
  const rows=await S.db.query(`UPDATE accounts a SET posting_role='operating_expense',posting_review='synthetic-R10'
    FROM expense_categories c WHERE a.tenant_id=$1 AND c.tenant_id=a.tenant_id AND c.account_id=a.id
    AND c.is_system AND c.sort_order BETWEEN 1 AND 8 RETURNING a.id`,[id])
  if(!rows.length)throw Error('Synthetic mapping missing')
}
