/**
 * Control totals of a Full Shop Backup (FB-2 / FB-6).
 *
 * Every backup carries its OWN immutable controls, computed by SQL inside the same consistent snapshot the rows were read from,
 * independently of the exporter's row loop. The restore recomputes the same named controls with the same SQL on the staged
 * data and again on the destination, and compares. The SQL lives here, in code: a backup file can name a control but can never
 * supply SQL. Controls compare source with destination ("did the destination reproduce the snapshot?"), never "is the source
 * perfect": the source ledger may not balance, and that is carried as it is.
 *
 * The SQL uses unqualified table names, so the same text runs on `public` (source, destination) and on a staging schema
 * (`SET LOCAL search_path = <stage>, public`).
 */
import crypto from 'node:crypto';
import { OWNERSHIP, restorableTables } from './ownership.js';

export type Q = (sql: string, params?: any[]) => Promise<any[]>;

export interface ControlContext {
  tenantId: string;
  /** Instants are stored as wall clock in this zone ("UTC" for Cloud and for a restored Cloud shop). */
  storageZone: string;
  /** The shop's own calendar: business days are days in this zone. */
  businessZone: string;
  /** User ids to leave out of the user controls (the setup owner kept by a restore). */
  ignoreUsers?: string[];
  /** Carried tables the measured database does not have (an older source schema): their row count is 0 by definition. */
  absentTables?: Set<string>;
}

export interface ControlResult { key: string; label: string; value: string; detail?: string[]; transform?: 'reservedReset' | 'usersHistorical' }

interface ScalarDef { kind: 'scalar'; key: string; label: string; sql: string; transform?: ControlResult['transform'] }
interface ListDef { kind: 'list'; key: string; label: string; sql: string; transform?: ControlResult['transform'] }
type Def = ScalarDef | ListDef;

/** $1 tenant, $2 storage zone, $3 business zone, $4 users to ignore. */
const S = (key: string, label: string, sql: string, transform?: ControlResult['transform']): ScalarDef => ({ kind: 'scalar', key, label, sql, transform });
const L = (key: string, label: string, sql: string, transform?: ControlResult['transform']): ListDef => ({ kind: 'list', key, label, sql, transform });

const ledgerDay = `TO_CHAR((created_at AT TIME ZONE $2) AT TIME ZONE $3, 'YYYY-MM-DD')`;

function rowCountSql(table: string): string {
  const t = OWNERSHIP.tables[table];
  if (table === 'tenants') return `SELECT COUNT(*)::text AS v FROM tenants WHERE id = $1`;
  if (table === 'users') return `SELECT COUNT(*)::text AS v FROM users WHERE tenant_id = $1 AND NOT (id = ANY($4::text[]))`;
  if (t.link === 'indirect') {
    // owned through its parents (users_branches): count the rows that hang off this tenant's users
    const viaUser = t.parents.find((p) => p.table === 'users');
    if (viaUser) return `SELECT COUNT(*)::text AS v FROM "${table}" x WHERE x."${viaUser.col}" IN (SELECT id FROM users WHERE tenant_id = $1 AND NOT (id = ANY($4::text[])))`;
    throw new Error(`no row-count rule for indirect table ${table}`);
  }
  return `SELECT COUNT(*)::text AS v FROM "${table}" WHERE tenant_id = $1`;
}

const BUSINESS: Def[] = [
  // ---- catalogue
  S('products.count', 'SKUs', `SELECT COUNT(*)::text AS v FROM shop_products WHERE tenant_id = $1`),
  S('products.active', 'Active SKUs', `SELECT COUNT(*) FILTER (WHERE is_active)::text AS v FROM shop_products WHERE tenant_id = $1`),
  // ---- inventory: counter, ledger, layers, each as the source has them
  S('inventory.lines', 'Stock lines (SKU x store rows)', `SELECT COUNT(*)::text AS v FROM shop_inventory WHERE tenant_id = $1`),
  S('inventory.quantity', 'Stock quantity on hand', `SELECT COALESCE(SUM(quantity_on_hand), 0)::text AS v FROM shop_inventory WHERE tenant_id = $1`),
  S('inventory.negative_lines', 'Stock lines below zero', `SELECT COUNT(*)::text AS v FROM shop_inventory WHERE tenant_id = $1 AND quantity_on_hand < 0`),
  S('inventory.reserved', 'Reserved quantity (mobile reservations; reset on restore)', `SELECT COALESCE(SUM(quantity_reserved), 0)::text AS v FROM shop_inventory WHERE tenant_id = $1`, 'reservedReset'),
  S('inventory.value_reported', 'Inventory value (quantity x average cost, else cost), active SKUs',
    `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id WHERE i.tenant_id = $1 AND p.is_active`),
  S('inventory.value_all', 'Inventory value, all SKUs',
    `SELECT COALESCE(SUM(i.quantity_on_hand * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0)), 0)::text AS v FROM shop_inventory i JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id WHERE i.tenant_id = $1`),
  L('inventory.by_sku_store', 'Stock per SKU and store', `SELECT product_id || '|' || warehouse_id AS k, quantity_on_hand::text AS v FROM shop_inventory WHERE tenant_id = $1 ORDER BY 1`),
  S('movements.count', 'Inventory movements', `SELECT COUNT(*)::text AS v FROM shop_inventory_movements WHERE tenant_id = $1`),
  S('movements.quantity', 'Movement quantity, net', `SELECT COALESCE(SUM(quantity), 0)::text AS v FROM shop_inventory_movements WHERE tenant_id = $1`),
  S('movements.total_cost', 'Movement cost, sum', `SELECT COALESCE(SUM(total_cost), 0)::text AS v FROM shop_inventory_movements WHERE tenant_id = $1`),
  L('movements.by_type', 'Movements by type (count|quantity|cost)', `SELECT type AS k, COUNT(*)::text || '|' || COALESCE(SUM(quantity), 0)::text || '|' || COALESCE(SUM(total_cost), 0)::text AS v FROM shop_inventory_movements WHERE tenant_id = $1 GROUP BY type ORDER BY 1`),
  L('movements.by_sku_store', 'Movement quantity per SKU and store', `SELECT product_id || '|' || warehouse_id AS k, SUM(quantity)::text AS v FROM shop_inventory_movements WHERE tenant_id = $1 GROUP BY product_id, warehouse_id ORDER BY 1`),
  S('batches.count', 'Batches', `SELECT COUNT(*)::text AS v FROM inventory_batches WHERE tenant_id = $1`),
  S('batches.remaining', 'Batch quantity remaining', `SELECT COALESCE(SUM(quantity_remaining), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1`),
  S('batches.received', 'Batch quantity received', `SELECT COALESCE(SUM(quantity_received), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1`),
  S('batches.value', 'Batch layer value (remaining x cost)', `SELECT COALESCE(SUM(quantity_remaining * cost_price), 0)::text AS v FROM inventory_batches WHERE tenant_id = $1`),
  L('batches.by_line', 'Batches per SKU and store (count|remaining)', `SELECT product_id || '|' || warehouse_id AS k, COUNT(*)::text || '|' || SUM(quantity_remaining)::text AS v FROM inventory_batches WHERE tenant_id = $1 GROUP BY product_id, warehouse_id ORDER BY 1`),
  // ---- purchasing and payables
  S('suppliers.count', 'Suppliers', `SELECT COUNT(*)::text AS v FROM shop_vendors WHERE tenant_id = $1`),
  S('bills.count', 'Purchase bills', `SELECT COUNT(*)::text AS v FROM purchase_bills WHERE tenant_id = $1`),
  S('bills.total', 'Purchase bills, total', `SELECT COALESCE(SUM(total_amount), 0)::text AS v FROM purchase_bills WHERE tenant_id = $1`),
  S('bills.paid', 'Purchase bills, paid', `SELECT COALESCE(SUM(paid_amount), 0)::text AS v FROM purchase_bills WHERE tenant_id = $1`),
  S('bills.balance_due', 'Supplier balances due (bills)', `SELECT COALESCE(SUM(balance_due), 0)::text AS v FROM purchase_bills WHERE tenant_id = $1`),
  L('bills.by_status', 'Purchase bills by status (count|total|due)', `SELECT COALESCE(status, '') AS k, COUNT(*)::text || '|' || SUM(total_amount)::text || '|' || SUM(balance_due)::text AS v FROM purchase_bills WHERE tenant_id = $1 GROUP BY status ORDER BY 1`),
  L('bills.by_supplier', 'Outstanding per supplier', `SELECT COALESCE(supplier_id, '') AS k, COUNT(*)::text || '|' || SUM(total_amount)::text || '|' || SUM(balance_due)::text AS v FROM purchase_bills WHERE tenant_id = $1 GROUP BY supplier_id ORDER BY 1`),
  S('bill_items.count', 'Purchase bill lines', `SELECT COUNT(*)::text AS v FROM purchase_bill_items WHERE tenant_id = $1`),
  S('bill_items.quantity', 'Purchase bill lines, quantity', `SELECT COALESCE(SUM(quantity), 0)::text AS v FROM purchase_bill_items WHERE tenant_id = $1`),
  S('supplier_payments.count', 'Supplier payments', `SELECT COUNT(*)::text AS v FROM supplier_payments WHERE tenant_id = $1`),
  S('supplier_payments.amount', 'Supplier payments, amount', `SELECT COALESCE(SUM(amount), 0)::text AS v FROM supplier_payments WHERE tenant_id = $1`),
  L('supplier_payments.by_supplier', 'Supplier payments per supplier', `SELECT COALESCE(supplier_id, '') AS k, COUNT(*)::text || '|' || SUM(amount)::text AS v FROM supplier_payments WHERE tenant_id = $1 GROUP BY supplier_id ORDER BY 1`),
  // ---- customers and khata
  S('contacts.count', 'Customers (contacts)', `SELECT COUNT(*)::text AS v FROM contacts WHERE tenant_id = $1`),
  L('contacts.by_type', 'Customers by type', `SELECT COALESCE(type, '') AS k, COUNT(*)::text AS v FROM contacts WHERE tenant_id = $1 GROUP BY type ORDER BY 1`),
  S('khata.entries', 'Khata entries', `SELECT COUNT(*)::text AS v FROM khata_ledger WHERE tenant_id = $1`),
  S('khata.debit', 'Khata debits', `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'debit'), 0)::text AS v FROM khata_ledger WHERE tenant_id = $1`),
  S('khata.credit', 'Khata credits (receipts)', `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'credit'), 0)::text AS v FROM khata_ledger WHERE tenant_id = $1`),
  S('khata.outstanding', 'Khata outstanding (debit - credit)', `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0)::text AS v FROM khata_ledger WHERE tenant_id = $1`),
  L('khata.by_contact', 'Khata outstanding per customer', `SELECT customer_id AS k, SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END)::text AS v FROM khata_ledger WHERE tenant_id = $1 GROUP BY customer_id ORDER BY 1`),
  S('customer_balance.count', 'Customer balance rows', `SELECT COUNT(*)::text AS v FROM customer_balance WHERE tenant_id = $1`),
  S('customer_balance.sum', 'Customer balance counter, sum', `SELECT COALESCE(SUM(balance), 0)::text AS v FROM customer_balance WHERE tenant_id = $1`),
  // ---- sales
  S('sales.count', 'Sales invoices', `SELECT COUNT(*)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.grand_total', 'Sales, grand total', `SELECT COALESCE(SUM(grand_total), 0)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.subtotal', 'Sales, subtotal', `SELECT COALESCE(SUM(subtotal), 0)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.tax', 'Sales, tax', `SELECT COALESCE(SUM(tax_total), 0)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.discount', 'Sales, discount', `SELECT COALESCE(SUM(discount_total), 0)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.total_paid', 'Sales, total_paid as stored (carried even when absurd)', `SELECT COALESCE(SUM(total_paid), 0)::text AS v FROM shop_sales WHERE tenant_id = $1`),
  L('sales.by_status', 'Sales by status (count|total)', `SELECT COALESCE(status, '') AS k, COUNT(*)::text || '|' || SUM(grand_total)::text AS v FROM shop_sales WHERE tenant_id = $1 GROUP BY status ORDER BY 1`),
  L('sales.by_payment', 'Sales by payment method (count|total)', `SELECT COALESCE(payment_method, '') AS k, COUNT(*)::text || '|' || SUM(grand_total)::text AS v FROM shop_sales WHERE tenant_id = $1 GROUP BY payment_method ORDER BY 1`),
  L('sales.by_day', 'Sales per business day (count|total): a time-zone error moves sales between days', `SELECT ${ledgerDay} AS k, COUNT(*)::text || '|' || SUM(grand_total)::text AS v FROM shop_sales WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`),
  S('sales.first', 'First sale (stored wall clock)', `SELECT COALESCE(MIN(created_at)::text, '') AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sales.last', 'Last sale (stored wall clock)', `SELECT COALESCE(MAX(created_at)::text, '') AS v FROM shop_sales WHERE tenant_id = $1`),
  S('sale_items.count', 'Sale lines', `SELECT COUNT(*)::text AS v FROM shop_sale_items WHERE tenant_id = $1`),
  S('sale_items.quantity', 'Sale lines, quantity', `SELECT COALESCE(SUM(quantity), 0)::text AS v FROM shop_sale_items WHERE tenant_id = $1`),
  S('sale_items.subtotal', 'Sale lines, subtotal', `SELECT COALESCE(SUM(subtotal), 0)::text AS v FROM shop_sale_items WHERE tenant_id = $1`),
  S('returns.count', 'Sales returns', `SELECT COUNT(*)::text AS v FROM shop_sales_returns WHERE tenant_id = $1`),
  S('returns.amount', 'Sales returns, amount', `SELECT COALESCE(SUM(total_return_amount), 0)::text AS v FROM shop_sales_returns WHERE tenant_id = $1`),
  S('return_items.count', 'Sales return lines', `SELECT COUNT(*)::text AS v FROM shop_sales_return_items WHERE tenant_id = $1`),
  // ---- expenses
  S('expenses.count', 'Expenses', `SELECT COUNT(*)::text AS v FROM expenses WHERE tenant_id = $1`),
  S('expenses.amount', 'Expenses, amount', `SELECT COALESCE(SUM(amount), 0)::text AS v FROM expenses WHERE tenant_id = $1`),
  L('expenses.by_category', 'Expenses per category', `SELECT COALESCE(category_id, '') AS k, COUNT(*)::text || '|' || SUM(amount)::text AS v FROM expenses WHERE tenant_id = $1 GROUP BY category_id ORDER BY 1`),
  // ---- accounting
  S('journals.count', 'Journal entries', `SELECT COUNT(*)::text AS v FROM journal_entries WHERE tenant_id = $1`),
  L('journals.by_module', 'Journal entries by module', `SELECT COALESCE(source_module, '') || '|' || COALESCE(status, '') AS k, COUNT(*)::text AS v FROM journal_entries WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`),
  S('ledger.count', 'Ledger lines', `SELECT COUNT(*)::text AS v FROM ledger_entries WHERE tenant_id = $1`),
  S('ledger.debit', 'Ledger debits', `SELECT COALESCE(SUM(debit), 0)::text AS v FROM ledger_entries WHERE tenant_id = $1`),
  S('ledger.credit', 'Ledger credits', `SELECT COALESCE(SUM(credit), 0)::text AS v FROM ledger_entries WHERE tenant_id = $1`),
  S('ledger.difference', 'Ledger debit - credit, as the source has it (not required to be zero)', `SELECT (COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0))::text AS v FROM ledger_entries WHERE tenant_id = $1`),
  S('ledger.unbalanced_journals', 'Journals whose lines do not balance', `SELECT COUNT(*)::text AS v FROM (SELECT journal_entry_id FROM ledger_entries WHERE tenant_id = $1 GROUP BY journal_entry_id HAVING SUM(debit) <> SUM(credit)) q`),
  L('ledger.by_account', 'Ledger per account (debit|credit)', `SELECT account_id AS k, SUM(debit)::text || '|' || SUM(credit)::text AS v FROM ledger_entries WHERE tenant_id = $1 GROUP BY account_id ORDER BY 1`),
  S('accounts.count', 'Chart of accounts', `SELECT COUNT(*)::text AS v FROM accounts WHERE tenant_id = $1`),
  L('accounts.codes', 'Accounts (code|name|type)', `SELECT id AS k, COALESCE(code, '') || '|' || name || '|' || COALESCE(type, '') AS v FROM accounts WHERE tenant_id = $1 ORDER BY 1`),
  S('bank_accounts.count', 'Cash/bank accounts', `SELECT COUNT(*)::text AS v FROM shop_bank_accounts WHERE tenant_id = $1`),
  S('bank_accounts.balance', 'Cash/bank account balance counters, sum', `SELECT COALESCE(SUM(balance), 0)::text AS v FROM shop_bank_accounts WHERE tenant_id = $1`),
  // ---- shifts and stores
  L('shifts.by_status', 'Shifts by status', `SELECT COALESCE(status, '') AS k, COUNT(*)::text AS v FROM cashier_shifts WHERE tenant_id = $1 GROUP BY status ORDER BY 1`),
  S('terminals.count', 'Terminals', `SELECT COUNT(*)::text AS v FROM shop_terminals WHERE tenant_id = $1`),
  S('branches.count', 'Branches', `SELECT COUNT(*)::text AS v FROM shop_branches WHERE tenant_id = $1`),
  L('warehouses.list', 'Stores (code|name)', `SELECT id AS k, COALESCE(code, '') || '|' || name AS v FROM shop_warehouses WHERE tenant_id = $1 ORDER BY 1`),
  // ---- people and numbering
  L('users.by_role', 'Users by role (restored users; the setup owner is excluded)', `SELECT COALESCE(role, '') AS k, COUNT(*)::text AS v FROM users WHERE tenant_id = $1 AND NOT (id = ANY($4::text[])) GROUP BY role ORDER BY 1`, 'usersHistorical'),
  L('document_counters', 'Document counters', `SELECT kind AS k, next_value::text AS v FROM document_counters WHERE tenant_id = $1 ORDER BY 1`),
  S('reserved.rows', 'Stock rows holding a reservation', `SELECT COUNT(*) FILTER (WHERE quantity_reserved <> 0)::text AS v FROM shop_inventory WHERE tenant_id = $1`, 'reservedReset'),
];

export function controlDefinitions(): Def[] {
  const rows: Def[] = restorableTables().map((t) => S(`rows.${t}`, `Rows in ${t}`, rowCountSql(t), t === 'users' ? 'usersHistorical' : undefined));
  return [...rows, ...BUSINESS];
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export const CONTROL_DETAIL_LIMIT = 20000;

/**
 * Numbers are compared by value, not by the scale a column happens to store: the source keeps quantities as numeric(20,6) (14673.000000), the
 * Standalone schema as numeric(15,2) (14673.00). A whole-string decimal loses its trailing zeros; inside a '|' separated list value every
 * decimal token does. Timestamps, ids and counts are untouched.
 */
const DEC = /^-?\d+\.\d+$/;
export const normaliseDecimal = (t: string): string => (DEC.test(t) ? t.replace(/\.?0+$/, '') || '0' : t);
const normaliseValue = (v: string): string => v.split('|').map(normaliseDecimal).join('|');

/** Run every control. `q` must see the data to measure (the source snapshot, a staging schema through search_path, or the destination). */
export async function runControls(q: Q, ctx: ControlContext): Promise<ControlResult[]> {
  const params = [ctx.tenantId, ctx.storageZone, ctx.businessZone, ctx.ignoreUsers ?? []];
  const out: ControlResult[] = [];
  for (const d of controlDefinitions()) {
    const absent = d.key.startsWith('rows.') && ctx.absentTables?.has(d.key.slice(5));
    if (absent) { out.push({ key: d.key, label: d.label, value: '0' }); continue; }
    const used = [1, 2, 3, 4].filter((i) => d.sql.includes(`$${i}`));
    // pg needs every referenced parameter, and only those: pass the subset in order
    const sql = renumber(d.sql, used);
    const rows = await q(sql, used.map((i) => params[i - 1]));
    if (d.kind === 'scalar') {
      out.push({ key: d.key, label: d.label, value: normaliseDecimal(String(rows[0]?.v ?? '')), ...(d.transform ? { transform: d.transform } : {}) });
    } else {
      const lines = rows.map((r: any) => `${r.k}=${normaliseValue(String(r.v))}`);
      out.push({
        key: d.key, label: d.label, value: `${rows.length}:${sha256(lines.join('\n'))}`,
        ...(lines.length <= CONTROL_DETAIL_LIMIT ? { detail: lines } : {}), ...(d.transform ? { transform: d.transform } : {}),
      });
    }
  }
  return out;
}

/** Re-number $n placeholders to $1.. for the subset actually used. */
function renumber(sql: string, used: number[]): string {
  const map = new Map(used.map((n, i) => [n, i + 1]));
  return sql.replace(/\$(\d)/g, (_, d) => `$${map.get(Number(d)) ?? d}`);
}

export interface ControlsDocument {
  schema: 'myshop-controls/1';
  tenantId: string;
  takenAt: string;
  storageZone: string;
  businessZone: string;
  controls: ControlResult[];
  /** Controls about the files, computed by the exporter. */
  files?: { count: number; bytes: number; sha256OfSortedHashes: string; references: number; missing: number };
}

export interface ControlDifference { key: string; label: string; source: string; destination: string; expectedDestination: string; transformed: boolean }

/**
 * Compare destination (or staging) controls with the snapshot's. A control that a declared transformation changes is compared
 * with the transformed expectation, and listed as an expected difference with BOTH values; anything else must be equal.
 */
export function compareControls(source: ControlResult[], actual: ControlResult[], expected: Partial<Record<string, string>> = {}): { differences: ControlDifference[]; expectedDifferences: ControlDifference[]; compared: number } {
  const byKey = new Map(actual.map((c) => [c.key, c]));
  const differences: ControlDifference[] = [];
  const expectedDifferences: ControlDifference[] = [];
  let compared = 0;
  for (const s of source) {
    compared += 1;
    const a = byKey.get(s.key);
    const want = expected[s.key] ?? s.value;
    const got = a?.value ?? '(missing)';
    const transformed = expected[s.key] !== undefined && expected[s.key] !== s.value;
    if (got !== want) differences.push({ key: s.key, label: s.label, source: s.value, destination: got, expectedDestination: want, transformed });
    else if (transformed) expectedDifferences.push({ key: s.key, label: s.label, source: s.value, destination: got, expectedDestination: want, transformed });
  }
  return { differences, expectedDifferences, compared };
}
