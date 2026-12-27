/**
 * Data import service: validate and import SKUs, inventory, bills, bill payments.
 * Returns row-level errors (row = 1-based Excel row, e.g. 2 = first data row).
 */
import { getDatabaseService } from './databaseService.js';
import { getShopService } from './shopService.js';
import { getProcurementService } from './procurementService.js';
import { resolveImportCategories } from './categories/categoryImport.js';
import { invalidateInventorySkuListCache } from './inventorySkuListCache.js';

export interface RowError {
  row: number;
  field?: string;
  message: string;
}

export interface ImportResult {
  success: boolean;
  errors: RowError[];
  imported?: number;
  /** WP-20: rows imported with a caveat (e.g. category not found and not created). */
  warnings?: RowError[];
  /** WP-20: categories created by the import ("Main" or "Main › Sub"). */
  categoriesCreated?: string[];
}

export class DataImportService {
  private db = getDatabaseService();

  /**
   * Validate and import SKU rows. Columns: Name, SKU, Barcode, Category, Subcategory, Unit, Cost Price, Retail Price,
   * Tax Rate (%), Reorder Point. Category names resolve to the tree; missing ones are created only for the owner.
   * uat.32: the whole file or nothing. Every row is checked first (duplicate SKU, upper or lower case, in the file or the
   * shop; duplicate barcode in the file or the shop; numbers that are not numbers), then categories and items are created
   * in one transaction, so a failure leaves no item and no category behind.
   */
  async validateAndImportSkus(
    tenantId: string,
    rows: any[],
    opts: { canCreateCategories?: boolean } = {}
  ): Promise<ImportResult> {
    const errors: RowError[] = [];
    const toCreate: any[] = [];
    const seenSkus = new Map<string, number>();
    const seenBarcodes = new Map<string, number>();

    for (let i = 0; i < rows.length; i++) {
      const excelRow = i + 2; // Row 1 = header, first data = row 2
      const r = rows[i];
      const name = trim(r?.Name ?? r?.name);
      const sku = trim(r?.SKU ?? r?.sku);
      const barcode = trim(r?.Barcode ?? r?.barcode);
      if (!name && !sku) continue; // skip empty rows
      if (!name) {
        errors.push({ row: excelRow, field: 'Name', message: 'Name is required.' });
      }
      if (!sku) {
        errors.push({ row: excelRow, field: 'SKU', message: 'SKU is required.' });
      }
      if (sku && seenSkus.has(sku.toLowerCase())) {
        errors.push({ row: excelRow, field: 'SKU', message: `Duplicate SKU in file: ${sku} (also on row ${seenSkus.get(sku.toLowerCase())}).` });
      }
      if (sku && !seenSkus.has(sku.toLowerCase())) seenSkus.set(sku.toLowerCase(), excelRow);
      if (barcode && seenBarcodes.has(barcode)) {
        errors.push({ row: excelRow, field: 'Barcode', message: `Duplicate barcode in file: ${barcode} (also on row ${seenBarcodes.get(barcode)}).` });
      }
      if (barcode && !seenBarcodes.has(barcode)) seenBarcodes.set(barcode, excelRow);
      const num = (field: string, v: any) => {
        const n = parseNum(v);
        if (isNaN(n) && trim(v) !== '') errors.push({ row: excelRow, field, message: `${field} must be a number.` });
        return n;
      };
      const cost = num('Cost Price', r?.CostPrice ?? r?.['Cost Price'] ?? r?.cost_price);
      const retail = num('Retail Price', r?.RetailPrice ?? r?.['Retail Price'] ?? r?.retail_price);
      const taxRate = num('Tax Rate (%)', r?.['Tax Rate (%)'] ?? r?.tax_rate ?? r?.taxRate);
      const reorder = num('Reorder Point', r?.['Reorder Point'] ?? r?.reorder_point);
      if (cost < 0 || retail < 0) {
        errors.push({ row: excelRow, field: 'Cost/Retail', message: 'Cost and retail price must be >= 0.' });
      }
      if (taxRate < 0 || taxRate > 100) {
        errors.push({ row: excelRow, field: 'Tax Rate (%)', message: 'Tax Rate (%) must be between 0 and 100.' });
      }
      if (errors.some(e => e.row === excelRow)) continue;
      toCreate.push({
        name,
        sku,
        barcode: barcode || null,
        category_id: null as string | null,
        subcategory_id: null as string | null,
        _excelRow: excelRow,
        _mainName: trim(r?.Category ?? r?.category),
        _subName: trim(r?.Subcategory ?? r?.subcategory ?? r?.['Sub-category']),
        unit: trim(r?.Unit ?? r?.unit) || 'pcs',
        cost_price: isNaN(cost) ? 0 : cost,
        retail_price: isNaN(retail) ? 0 : retail,
        tax_rate: isNaN(taxRate) ? 0 : taxRate,
        reorder_point: isNaN(reorder) || reorder < 0 ? 10 : Math.floor(reorder),
      });
    }

    const existing = await this.db.query(
      'SELECT sku, barcode FROM shop_products WHERE tenant_id = $1',
      [tenantId]
    );
    const existingSkus = new Set(existing.map((x: any) => (x.sku || '').trim().toLowerCase()));
    const existingBarcodes = new Set(existing.map((x: any) => (x.barcode || '').trim()).filter(Boolean));
    for (const row of toCreate) {
      if (existingSkus.has(row.sku.toLowerCase())) {
        errors.push({ row: row._excelRow, field: 'SKU', message: `SKU "${row.sku}" already exists in the system.` });
      }
      if (row.barcode && existingBarcodes.has(row.barcode)) {
        errors.push({ row: row._excelRow, field: 'Barcode', message: `Barcode "${row.barcode}" already belongs to another item.` });
      }
    }
    if (errors.length > 0) {
      return { success: false, errors: errors.sort((a, b) => a.row - b.row) };
    }

    const shop = getShopService();
    let current = 0;
    try {
      const outcome = await this.db.transaction(async (tx: any) => {
        const existingCats = await tx.query(
          `SELECT id, name, parent_id, archived_at FROM categories WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL`,
          [tenantId]
        );
        const catOutcome = await resolveImportCategories(
          tenantId,
          existingCats,
          toCreate.map((row) => ({ excelRow: row._excelRow, main: row._mainName, sub: row._subName, target: row })),
          !!opts.canCreateCategories,
          tx
        );
        for (const row of toCreate) {
          current = row._excelRow;
          const { _excelRow, _mainName, _subName, ...product } = row;
          await shop.createProduct(tenantId, product, { client: tx });
        }
        return catOutcome;
      });
      invalidateInventorySkuListCache(tenantId);
      return { success: true, errors: [], imported: toCreate.length, warnings: outcome.warnings, categoriesCreated: outcome.created };
    } catch (e: any) {
      return { success: false, errors: [{ row: current, message: `${sentence(e?.message || 'Failed to create the item')} Nothing was imported.` }] };
    }
  }

  /**
   * Validate and import opening stock rows. Columns: SKU, Warehouse Code, Quantity.
   * uat.32 (Rafi, 27 Dec): the file is the opening quantity of items that have no stock yet. Every row is checked first;
   * any problem refuses the whole file with the rows named, and nothing is written. A row is refused when its item already
   * has stock or any stock movement in that warehouse (so the same file imported twice is refused, and later changes go
   * through a stock count). The quantities are posted in one transaction against Opening Balance Equity (31005), at the
   * item's cost, as the signed-in user. No purchase bill is created.
   */
  async validateAndImportInventory(tenantId: string, rows: any[], userId?: string): Promise<ImportResult> {
    const errors: RowError[] = [];
    if (!userId) return { success: false, errors: [{ row: 0, message: 'Sign in again before importing stock.' }] };
    const products = await this.db.query('SELECT id, sku FROM shop_products WHERE tenant_id = $1', [tenantId]);
    const skuToId = new Map(products.map((p: any) => [(p.sku || '').toLowerCase().trim(), p.id]));
    const warehouses = await this.db.query('SELECT id, code FROM shop_warehouses WHERE tenant_id = $1 ORDER BY created_at, id', [tenantId]);
    const codeToWh = new Map(warehouses.map((w: any) => [(w.code || '').toUpperCase().trim(), w.id]));
    const mainWh = codeToWh.get('MAIN') ?? warehouses[0]?.id;

    const lines: { productId: string; warehouseId: string; quantity: number; excelRow: number; sku: string; whCode: string }[] = [];
    const seen = new Map<string, number>();

    for (let i = 0; i < rows.length; i++) {
      const excelRow = i + 2;
      const r = rows[i];
      const sku = trim(r?.SKU ?? r?.sku);
      const rawWh = trim(r?.['Warehouse Code'] ?? r?.warehouse_code ?? r?.warehouseCode);
      const rawQty = r?.Quantity ?? r?.quantity;
      const qty = parseNum(rawQty);
      if (!sku && trim(rawQty) === '' && !rawWh) continue; // empty row
      if (!sku) {
        errors.push({ row: excelRow, field: 'SKU', message: 'SKU is required.' });
        continue;
      }
      const productId = skuToId.get(sku.toLowerCase());
      if (!productId) {
        errors.push({ row: excelRow, field: 'SKU', message: `SKU "${sku}" not found. Add the product first or use the correct SKU.` });
        continue;
      }
      const warehouseId = rawWh ? codeToWh.get(rawWh.toUpperCase()) : mainWh;
      if (!warehouseId) {
        errors.push({ row: excelRow, field: 'Warehouse Code', message: rawWh ? `Warehouse code "${rawWh}" not found.` : 'No warehouse found. Create a warehouse first.' });
        continue;
      }
      if (isNaN(qty)) {
        errors.push({ row: excelRow, field: 'Quantity', message: 'Quantity must be a number.' });
        continue;
      }
      if (qty < 0) {
        errors.push({ row: excelRow, field: 'Quantity', message: 'Quantity cannot be negative.' });
        continue;
      }
      const key = productId + '|' + warehouseId;
      if (seen.has(key)) {
        errors.push({ row: excelRow, field: 'SKU', message: `SKU "${sku}" is already in this file for the same warehouse (row ${seen.get(key)}).` });
        continue;
      }
      seen.set(key, excelRow);
      if (qty === 0) continue; // nothing to load
      lines.push({ productId, warehouseId, quantity: qty, excelRow, sku, whCode: rawWh || 'MAIN' });
    }
    if (errors.length > 0) return { success: false, errors };
    if (!lines.length) return { success: false, errors: [{ row: 0, message: 'No quantities to import.' }] };

    try {
      const imported = await getShopService().importOpeningStock(tenantId, userId, lines);
      return { success: true, errors: [], imported };
    } catch (e: any) {
      if (Array.isArray(e?.rowErrors)) return { success: false, errors: e.rowErrors };
      return { success: false, errors: [{ row: e?.excelRow ?? 0, message: `${sentence(e?.message || 'Failed to import stock')} Nothing was imported.` }] };
    }
  }

  /**
   * Validate and import purchase bills.
   * Rows: Bill Number, Bill Date, Due Date, Supplier Name, SKU, Quantity, Unit Cost, Tax Amount, Subtotal
   * Multiple rows with same Bill Number form one bill with multiple line items.
   */
  async validateAndImportBills(tenantId: string, rows: any[]): Promise<ImportResult> {
    const errors: RowError[] = [];
    const products = await this.db.query('SELECT id, sku FROM shop_products WHERE tenant_id = $1', [tenantId]);
    const skuToId = new Map(products.map((p: any) => [(p.sku || '').toLowerCase().trim(), p.id]));
    const vendors = await this.db.query('SELECT id, name FROM shop_vendors WHERE tenant_id = $1 AND is_active = TRUE', [tenantId]);
    const vendorByName = new Map(vendors.map((v: any) => [(v.name || '').toLowerCase().trim(), v.id]));

    const byBill: Record<string, { billNumber: string; billDate: string; dueDate: string; supplierName: string; items: any[]; firstRow: number }> = {};

    for (let i = 0; i < rows.length; i++) {
      const excelRow = i + 2;
      const r = rows[i];
      const billNumber = trim(r?.['Bill Number'] ?? r?.bill_number ?? r?.billNumber);
      const billDate = trim(r?.['Bill Date'] ?? r?.bill_date ?? r?.billDate);
      const dueDate = trim(r?.['Due Date'] ?? r?.due_date ?? r?.dueDate);
      const supplierName = trim(r?.['Supplier Name'] ?? r?.supplier_name ?? r?.supplierName);
      const sku = trim(r?.SKU ?? r?.sku);
      const quantity = parseNum(r?.Quantity ?? r?.quantity);
      const unitCost = parseNum(r?.['Unit Cost'] ?? r?.unit_cost ?? r?.unitCost);
      const taxAmount = parseNum(r?.['Tax Amount'] ?? r?.tax_amount ?? r?.taxAmount);
      const subtotal = parseNum(r?.Subtotal ?? r?.subtotal);

      if (!billNumber && !supplierName && !sku) continue;

      if (!billNumber) {
        errors.push({ row: excelRow, field: 'Bill Number', message: 'Bill Number is required.' });
      }
      if (!billDate) {
        errors.push({ row: excelRow, field: 'Bill Date', message: 'Bill Date is required (e.g. YYYY-MM-DD).' });
      }
      if (!supplierName) {
        errors.push({ row: excelRow, field: 'Supplier Name', message: 'Supplier Name is required.' });
      }
      if (!sku) {
        errors.push({ row: excelRow, field: 'SKU', message: 'SKU is required.' });
      } else if (!skuToId.get(sku.toLowerCase())) {
        errors.push({ row: excelRow, field: 'SKU', message: `SKU "${sku}" not found.` });
      }
      if (quantity === undefined || isNaN(quantity) || quantity <= 0) {
        errors.push({ row: excelRow, field: 'Quantity', message: 'Quantity must be a positive number.' });
      }
      if (unitCost === undefined || isNaN(unitCost) || unitCost < 0) {
        errors.push({ row: excelRow, field: 'Unit Cost', message: 'Unit Cost must be >= 0.' });
      }
      if (errors.some(e => e.row === excelRow)) continue;

      const key = `${billNumber}|${billDate}|${supplierName}`.toLowerCase();
      if (!byBill[key]) {
        byBill[key] = {
          billNumber,
          billDate,
          dueDate: dueDate || billDate,
          supplierName,
          items: [],
          firstRow: excelRow,
        };
      }
      const productId = skuToId.get(sku.toLowerCase());
      const sub = !isNaN(subtotal) && subtotal >= 0 ? subtotal : quantity * unitCost;
      const tax = !isNaN(taxAmount) && taxAmount >= 0 ? taxAmount : 0;
      byBill[key].items.push({
        productId,
        quantity,
        unitCost,
        taxAmount: tax,
        subtotal: sub,
        excelRow,
      });
    }

    for (const key of Object.keys(byBill)) {
      const b = byBill[key];
      const supplierId = vendorByName.get(b.supplierName.toLowerCase());
      if (!supplierId) {
        errors.push({ row: b.firstRow, field: 'Supplier Name', message: `Supplier "${b.supplierName}" not found. Add the vendor first.` });
      }
    }
    if (errors.length > 0) return { success: false, errors };

    const proc = getProcurementService();
    let imported = 0;
    for (const key of Object.keys(byBill)) {
      const b = byBill[key];
      const supplierId = vendorByName.get(b.supplierName.toLowerCase())!;
      const items = b.items.map(it => ({
        productId: it.productId,
        quantity: it.quantity,
        unitCost: it.unitCost,
        taxAmount: it.taxAmount,
        subtotal: it.subtotal,
      }));
      const subtotal = items.reduce((s, i) => s + i.subtotal, 0);
      const taxTotal = items.reduce((s, i) => s + (i.taxAmount || 0), 0);
      const totalAmount = subtotal + taxTotal;
      try {
        await proc.createPurchaseBill(tenantId, {
          supplierId,
          billNumber: b.billNumber,
          billDate: b.billDate,
          dueDate: b.dueDate || undefined,
          items,
          subtotal,
          taxTotal,
          totalAmount,
          paymentStatus: 'Credit',
          paidAmount: 0,
        });
        imported++;
      } catch (e: any) {
        errors.push({ row: b.firstRow, message: e.message || 'Failed to create bill.' });
        return { success: false, errors };
      }
    }
    return { success: true, errors: [], imported };
  }

  /**
   * Validate and import bill payments (supplier payments).
   * Rows: Supplier Name, Payment Date, Amount, Payment Method (Cash/Bank/Card), Bank Account Name (optional), Reference, Notes, Bill Number (to allocate), Amount Allocated
   * Multiple rows with same Supplier Name + Payment Date + Amount can be one payment with multiple allocations; we group by (supplier, date, amount) and collect allocations.
   */
  async validateAndImportPayments(tenantId: string, rows: any[]): Promise<ImportResult> {
    const errors: RowError[] = [];
    const vendors = await this.db.query('SELECT id, name FROM shop_vendors WHERE tenant_id = $1 AND is_active = TRUE', [tenantId]);
    const vendorByName = new Map(vendors.map((v: any) => [(v.name || '').toLowerCase().trim(), v.id]));
    const bills = await this.db.query(
      `SELECT pb.id, pb.bill_number, pb.balance_due FROM purchase_bills pb WHERE pb.tenant_id = $1`,
      [tenantId]
    );
    const billByNumber = new Map(bills.map((b: any) => [(b.bill_number || '').trim().toLowerCase(), b]));
    const bankAccounts = await this.db.query(
      'SELECT id, name FROM shop_bank_accounts WHERE tenant_id = $1 AND is_active = TRUE',
      [tenantId]
    );
    const bankByName = new Map(bankAccounts.map((ba: any) => [(ba.name || '').toLowerCase().trim(), ba.id]));

    const byPayment: Record<string, { supplierName: string; paymentDate: string; amount: number; method: string; bankName: string; reference: string; notes: string; allocations: { billNumber: string; amount: number }[]; firstRow: number }> = {};

    for (let i = 0; i < rows.length; i++) {
      const excelRow = i + 2;
      const r = rows[i];
      const supplierName = trim(r?.['Supplier Name'] ?? r?.supplier_name ?? r?.supplierName);
      const paymentDate = trim(r?.['Payment Date'] ?? r?.payment_date ?? r?.paymentDate);
      const amount = parseNum(r?.Amount ?? r?.amount);
      const method = trim(r?.['Payment Method'] ?? r?.payment_method ?? r?.paymentMethod) || 'Cash';
      const bankName = trim(r?.['Bank Account Name'] ?? r?.bank_account_name ?? r?.bankAccountName);
      const reference = trim(r?.Reference ?? r?.reference);
      const notes = trim(r?.Notes ?? r?.notes);
      const billNumber = trim(r?.['Bill Number'] ?? r?.bill_number ?? r?.billNumber);
      const amountAllocated = parseNum(r?.['Amount Allocated'] ?? r?.amount_allocated ?? r?.amountAllocated);

      if (!supplierName && !paymentDate && (amount === undefined || isNaN(amount))) continue;

      if (!supplierName) {
        errors.push({ row: excelRow, field: 'Supplier Name', message: 'Supplier Name is required.' });
      }
      if (!paymentDate) {
        errors.push({ row: excelRow, field: 'Payment Date', message: 'Payment Date is required (e.g. YYYY-MM-DD).' });
      }
      if (amount === undefined || isNaN(amount) || amount <= 0) {
        errors.push({ row: excelRow, field: 'Amount', message: 'Amount must be a positive number.' });
      }
      const validMethod = ['Cash', 'Bank', 'Card'].includes(method) ? method : 'Cash';
      if (billNumber && (amountAllocated === undefined || isNaN(amountAllocated) || amountAllocated <= 0)) {
        errors.push({ row: excelRow, field: 'Amount Allocated', message: 'When Bill Number is set, Amount Allocated must be a positive number.' });
      }
      if (errors.some(e => e.row === excelRow)) continue;

      const key = `${supplierName}|${paymentDate}|${amount}`.toLowerCase();
      if (!byPayment[key]) {
        byPayment[key] = {
          supplierName,
          paymentDate,
          amount,
          method: validMethod,
          bankName: bankName || '',
          reference: reference || '',
          notes: notes || '',
          allocations: [],
          firstRow: excelRow,
        };
      }
      if (billNumber) {
        const bill = billByNumber.get(billNumber.toLowerCase());
        if (!bill) {
          errors.push({ row: excelRow, field: 'Bill Number', message: `Bill "${billNumber}" not found.` });
        } else {
          const allocAmount = !isNaN(amountAllocated) && amountAllocated > 0 ? amountAllocated : amount;
          const existing = byPayment[key].allocations.find((a: any) => a.billNumber === bill.id);
          if (existing) existing.amount += allocAmount;
          else byPayment[key].allocations.push({ billNumber: bill.id, amount: allocAmount });
        }
      }
    }

    for (const key of Object.keys(byPayment)) {
      const p = byPayment[key];
      if (!vendorByName.get(p.supplierName.toLowerCase())) {
        errors.push({ row: p.firstRow, field: 'Supplier Name', message: `Supplier "${p.supplierName}" not found.` });
      }
    }
    if (errors.length > 0) return { success: false, errors };

    const proc = getProcurementService();
    let imported = 0;
    for (const key of Object.keys(byPayment)) {
      const p = byPayment[key];
      const supplierId = vendorByName.get(p.supplierName.toLowerCase())!;
      let bankAccountId: string | undefined;
      if (p.bankName && p.method === 'Bank') {
        bankAccountId = bankByName.get(p.bankName.toLowerCase());
      }
      const allocations = p.allocations.length > 0
        ? p.allocations.map(a => ({ purchaseBillId: a.billNumber, amount: a.amount }))
        : [];
      try {
        await proc.recordSupplierPayment(tenantId, {
          supplierId,
          amount: p.amount,
          paymentMethod: p.method as 'Cash' | 'Bank' | 'Card',
          bankAccountId,
          paymentDate: p.paymentDate,
          reference: p.reference || undefined,
          notes: p.notes || undefined,
          allocations: allocations.length ? allocations : [],
        });
        imported++;
      } catch (e: any) {
        errors.push({ row: p.firstRow, message: e.message || 'Failed to record payment.' });
        return { success: false, errors };
      }
    }
    return { success: true, errors: [], imported };
  }
}

/** "disk full" -> "disk full." so a following sentence reads well. */
function sentence(m: string): string {
  const t = String(m).trim();
  return /[.!?]$/.test(t) ? t : t + '.';
}

function trim(v: any): string {
  if (v == null) return '';
  return String(v).trim();
}

function parseNum(v: any): number {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/,/g, '');
  const n = parseFloat(s);
  return isNaN(n) ? NaN : n;
}

let _instance: DataImportService | null = null;

export function getDataImportService(): DataImportService {
  if (!_instance) _instance = new DataImportService();
  return _instance;
}
