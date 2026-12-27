import { getDatabaseService } from './databaseService.js';
import {
  insertPurchaseBatch,
} from './inventoryBatchService.js';

export interface PurchaseBillItemInput {
  productId: string;
  quantity: number;
  unitCost: number;
  taxAmount?: number;
  subtotal: number;
  /** Required for new purchase lines: YYYY-MM-DD, must be >= today */
  expiryDate?: string;
  /** Optional; auto-generated when omitted */
  batchNo?: string;
}

/** WP-21-D7: who pays and the drawer/safe they name; set by the routes from the session (never read from the request). */
import {validateFunding,fundingNameSql,type ReservedFunds} from './fundingGuard.js';
import {todayYmdInTimezone,resolveTenantTimezone} from '../utils/shopTimezone.js';
export type CounterCashInput = { reserved?:ReservedFunds; userId: string | null | undefined; role: string | null | undefined; request?: CashSourceRequest | null } | null;

export interface CreatePurchaseBillInput {
  warehouseId?: string;
  counterCash?: CounterCashInput;
  supplierId: string;
  billNumber: string;
  billDate: string;
  dueDate?: string;
  items: PurchaseBillItemInput[];
  subtotal: number;
  taxTotal: number;
  totalAmount: number;
  /** Paid at purchase time (immediate cash/bank) */
  paidAmount?: number;
  /** Cash | Bank | Credit. If Credit, paidAmount should be 0. */
  paymentStatus: 'Credit' | 'Paid' | 'Partial';
  /** For Paid/Partial: legacy shop_bank_accounts id */
  bankAccountId?: string;
  /** For Paid/Partial: chart of accounts asset id to pay from (preferred) */
  chartAccountId?: string;
  notes?: string;
  userId?: string;
  /**
   * When true, only the bill header and line rows are stored. No inventory, batches,
   * inventory movements, or accounting until the bill is posted.
   */
  saveAsDraft?: boolean;
}

export interface SupplierPaymentInput {
  supplierId: string;
  amount: number;
  paymentMethod: 'Cash' | 'Bank' | 'Card';
  /** shop_bank_accounts id (legacy); optional when chartAccountId is set */
  bankAccountId?: string;
  /** Chart of Accounts asset id to credit (Settings → Chart of Accounts) */
  chartAccountId?: string;
  paymentDate: string;
  reference?: string;
  notes?: string;
  /** Allocations: which bills to apply this payment to */
  allocations: { purchaseBillId: string; amount: number }[];
}

import { getAccountingService } from './accountingService.js';
import { cashAccountIds, counterCashSource, type CashSourceRequest } from './cashDrawer.js';
import { routeJournalToSafe } from './safeCash.js';
import { invalidateInventorySkuListCache } from './shopService.js';
import { COA } from '../constants/accountCodes.js';
import { stockValueRows } from './reporting/stockValue.js';
import { UseCorrectionsError } from './corrections/types.js';


/** WP-17: posted bills are corrected, never edited or deleted in place (owner decision 1). */
function postedBillError(billId: string, billNumber: string | null | undefined): UseCorrectionsError {
  return new UseCorrectionsError(
    'purchase_bill',
    billId,
    `Bill ${billNumber || ''} is posted, so it can no longer be edited or deleted here. Open Purchases, find the bill and choose Correct… to reverse it or post a corrected bill. The original stays on record.`.replace('Bill  is', 'This bill is')
  );
}

export class ProcurementService {
  private db = getDatabaseService();

  /** WP-17 sign rule (plan §R.3): ordinary bills never carry negative amounts; only linked reversals do. */
  private async receiptLocation(client:any,tenantId:string,data:CreatePurchaseBillInput){
    const sites=await client.query(`SELECT id FROM shop_warehouses WHERE tenant_id=$1 AND is_active
       AND ($2::text IS NULL OR id=$2) FOR SHARE`,[tenantId,data.warehouseId||null])
    if(sites.length!==1)throw Error('Select one active receipt location before posting.')
    if(!data.items?.length)throw Error('At least one purchase line is required.')
    const cents=(v:number)=>Math.round(v*100)
    const sum=data.items.reduce((a,i)=>a+Number(i.subtotal),0)
    const tax=data.items.reduce((a,i)=>a+Number(i.taxAmount??0),0)
    if(cents(sum)!==cents(data.subtotal)||cents(tax)!==cents(data.taxTotal)||cents(sum+tax)!==cents(data.totalAmount))
      throw Error('Unallocated purchase amount '+(data.totalAmount-sum-tax).toFixed(2)+'. Verify the lines, tax and total.')
    return sites[0].id
  }

  private validateBillAmounts(data: Partial<CreatePurchaseBillInput>): void {
    for(const [field,value] of Object.entries(data)){
      if(/^(freight|freightamount|freightcost|shipping|shippingcost|deliverycharges?|discount|billdiscount|discountamount|discounttotal|totaldiscount|additionalcharges?)$/i.test(field.replace(/_/g,'')) && value!=null && Number(value)!==0)
        throw Error('Unsupported allocation for '+field+' ('+String(value)+'). Review the purchase lines before posting.')
    }
    const nonNeg = (v: unknown, label: string) => {
      if (v != null && (!Number.isFinite(Number(v)) || Number(v) < 0)) throw new Error(`${label} must be zero or positive`);
    };
    nonNeg(data.subtotal, 'Subtotal');
    nonNeg(data.taxTotal, 'Tax total');
    nonNeg(data.totalAmount, 'Total amount');
    nonNeg(data.paidAmount, 'Paid amount');
    let line = 0;
    for (const item of data.items || []) {
      line += 1;
      nonNeg(item.subtotal, `Line ${line}: subtotal`);
      nonNeg(item.taxAmount, `Line ${line}: tax`);
    }
  }

  private validatePurchaseItemsForBatches(items: PurchaseBillItemInput[]): void {
    const today = new Date().toISOString().slice(0, 10);
    let line = 0;
    for (const item of items) {
      line += 1;
      if (!item.productId) throw new Error(`Line ${line}: product is required`);
      if (!item.quantity || item.quantity <= 0) throw new Error(`Line ${line}: quantity must be greater than 0`);
      if (item.unitCost == null || item.unitCost < 0) throw new Error(`Line ${line}: cost price must be zero or positive`);
      const exp = item.expiryDate?.trim();
      if (!exp) throw new Error(`Line ${line}: expiry date is required`);
      if (exp < today) throw new Error(`Line ${line}: expiry date must be today or a future date`);
    }
  }

  /** Same checks a posted bill gets on create; used by the corrections engine for a corrected bill. */
  validateForCorrection(data: CreatePurchaseBillInput): void {
    if (!data.items?.length) throw new Error('Purchase bill must have at least one line item');
    this.validatePurchaseItemsForBatches(data.items);
    this.validateBillAmounts(data);
  }

  /** Draft lines: expiry optional; when set, must be today or later. */
  private validateDraftPurchaseItems(items: PurchaseBillItemInput[]): void {
    const today = new Date().toISOString().slice(0, 10);
    let line = 0;
    for (const item of items) {
      line += 1;
      if (!item.productId) throw new Error(`Line ${line}: product is required`);
      if (!item.quantity || item.quantity <= 0) throw new Error(`Line ${line}: quantity must be greater than 0`);
      if (item.unitCost == null || item.unitCost < 0) throw new Error(`Line ${line}: cost price must be zero or positive`);
      const exp = item.expiryDate?.trim();
      if (exp && exp < today) throw new Error(`Line ${line}: expiry date must be today or a future date`);
    }
  }

  /**
   * Warehouse for purchase receipts. Prefer branch-linked warehouse (id = branch id) so POS
   * branch stock matches procurement; legacy tenants may only have a standalone warehouse.
   */
  private async ensureWarehouseId(client: any, tenantId: string): Promise<string> {
    const branchLinked = await client.query(
      `SELECT w.id FROM shop_warehouses w
       INNER JOIN shop_branches b ON b.id = w.id AND b.tenant_id = w.tenant_id
       WHERE w.tenant_id = $1 AND COALESCE(w.is_active, TRUE) = TRUE
       ORDER BY b.name ASC
       LIMIT 1`,
      [tenantId]
    );
    if (branchLinked.length > 0) return branchLinked[0].id as string;

    const whRows = await client.query(
      `SELECT id FROM shop_warehouses
       WHERE tenant_id = $1 AND COALESCE(is_active, TRUE) = TRUE
       ORDER BY name ASC
       LIMIT 1`,
      [tenantId]
    );
    if (whRows.length === 0) {
      const ins = await client.query(
        `INSERT INTO shop_warehouses (tenant_id, name, code, location, is_active)
         VALUES ($1, 'Main Warehouse', 'MAIN', 'Default', TRUE) RETURNING id`,
        [tenantId]
      );
      return ins[0].id as string;
    }
    return whRows[0].id as string;
  }

  private bumpInventoryCaches(tenantId: string) {
    invalidateInventorySkuListCache(tenantId);
  }

  /**
   * Resolve the chart account to credit for a supplier payment and optional shop bank row for balance updates.
   */
  private async resolveSupplierPaymentCredit(
    client: any,
    tenantId: string,
    data: Pick<SupplierPaymentInput,'bankAccountId'|'chartAccountId'>,
    context?: CounterCashInput | null
  ) {
    return validateFunding(client,tenantId,data.chartAccountId,data.bankAccountId,context);
  }

  /** Amount paid at purchase (Paid / Partial). Credit bills return 0. */
  private paidAmountAtPurchase(data: CreatePurchaseBillInput): number {
    if (data.paymentStatus === 'Credit') return 0;
    if (data.paymentStatus === 'Paid') return data.totalAmount;
    const partial = data.paidAmount ?? 0;
    return partial > 0 ? partial : 0;
  }

  /**
   * Record supplier payment inside an existing transaction (allocations + AP/cash journal).
   * Also used by the corrections engine (edit = reverse + this, in one transaction). `strict` (corrections)
   * additionally checks each allocation against the supplier and the bill's open balance.
   */
  async applySupplierPaymentInTransaction(
    client: any,
    tenantId: string,
    data: SupplierPaymentInput,
    opts: {
      strict?: boolean;
      createdBy?: string | null;
      correctedFromId?: string | null;
      /** WP-21-D7: who pays and the drawer/safe they name (set by the routes; corrections pass their own attachment). */
      counterCash?: CounterCashInput;
    } = {}
  ): Promise<string> {
    // WP-17 sign rule (plan §R.3): ordinary payments and allocations are positive.
    if (!Number.isFinite(Number(data.amount)) || Number(data.amount) <= 0) {
      throw new Error('Payment amount must be greater than 0');
    }
    for (const alloc of data.allocations || []) {
      if (!Number.isFinite(Number(alloc.amount)) || Number(alloc.amount) < 0) {
        throw new Error('Allocation amounts must be zero or positive');
      }
    }
    const {chartAccountId:cashBankAccId,bankAccountIdForBalance:bankIdToUpdate,method} =
      await this.resolveSupplierPaymentCredit(client,tenantId,data,opts.counterCash);
    if ((data.paymentMethod==='Cash') !== (method==='Cash')) {
      throw Object.assign(Error('Payment account selection changed. Refresh and select again.'),{statusCode:400});
    }

    const payRes = await client.query(
      `INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, bank_account_id, payment_date, reference, notes,
         credit_account_id, balance_account_id, created_by, corrected_from_id, correction_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [
        tenantId,
        data.supplierId,
        data.amount,
        data.paymentMethod,
        bankIdToUpdate,
        data.paymentDate,
        data.reference || null,
        data.notes || null,
        cashBankAccId,
        bankIdToUpdate || null,
        opts.createdBy ?? null,
        opts.correctedFromId ?? null,
        opts.correctedFromId ? 'correction' : null,
      ]
    );
    const paymentId = payRes[0].id as string;
    const affectedBillIds: string[] = [];

    let allocTotal = 0;
    for (const alloc of data.allocations) {
      if (alloc.amount <= 0) continue;
      const br = await client.query(
        `SELECT is_posted, supplier_id, balance_due, bill_number, correction_status FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, alloc.purchaseBillId]
      );
      if (br.length === 0) throw new Error('Purchase bill not found');
      if (!this.isPostedBillRow(br[0])) {
        throw new Error('Supplier payments cannot be applied to draft purchase bills. Post the bill first.');
      }
      if (opts.strict) {
        const b = br[0];
        if (String(b.supplier_id) !== String(data.supplierId)) throw new Error(`Bill ${b.bill_number} belongs to another supplier.`);
        if (b.correction_status === 'reversed' || b.correction_status === 'corrected' || b.correction_status === 'reversal') {
          throw new Error(`Bill ${b.bill_number} has been reversed; payments cannot be applied to it.`);
        }
        if (Number(alloc.amount) > (parseFloat(b.balance_due) || 0) + 0.005) {
          throw new Error(`Amount for bill ${b.bill_number} is more than its open balance (${(parseFloat(b.balance_due) || 0).toFixed(2)}).`);
        }
        allocTotal += Number(alloc.amount);
      }
      await client.query(
        `INSERT INTO purchase_bill_payments (tenant_id, purchase_bill_id, supplier_payment_id, amount)
         VALUES ($1, $2, $3, $4)`,
        [tenantId, alloc.purchaseBillId, paymentId, alloc.amount]
      );
      await client.query(
        `UPDATE purchase_bills
         SET paid_amount = paid_amount + $1, balance_due = balance_due - $1, updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [alloc.amount, alloc.purchaseBillId, tenantId]
      );
      affectedBillIds.push(alloc.purchaseBillId);
    }
    if (opts.strict && allocTotal > Number(data.amount) + 0.005) {
      throw new Error('Allocations add up to more than the payment amount.');
    }
    await this.recalcPostedBillPaymentStatuses(client, tenantId, affectedBillIds);

    const apAccId = await this.getOrCreateAccount(
      client,
      tenantId,
      'Trade Payables (Suppliers)',
      'Liability',
      COA.TRADE_PAYABLES
    );

    const ref = data.reference || `SP-${paymentId.slice(0, 8)}`;
    const journalRes = await client.query(
      `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
       VALUES ($1, $2, $3, $4, 'Purchases', $5, 'Posted') RETURNING id`,
      [tenantId, data.paymentDate, ref, `Supplier payment ${ref}`, paymentId]
    );
    const journalId = journalRes[0].id;

    await client.query(
      `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
       VALUES ($1, $2, $3, $4, 0)`,
      [tenantId, journalId, apAccId, data.amount]
    );
    await client.query(
      `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
       VALUES ($1, $2, $3, 0, $4)`,
      [tenantId, journalId, cashBankAccId, data.amount]
    );

    if (bankIdToUpdate) {
      await client.query(
        `UPDATE shop_bank_accounts SET balance = COALESCE(balance, 0) - $1, updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [data.amount, bankIdToUpdate, tenantId]
      );
    }

    // WP-21-D7: cash paid to a supplier out of the drawer's cash account goes through a drawer — the open day (Simple) or
    // the payer's open shift — or the owner's safe with a note (Cash in Safe); with no drawer open only the owner, from
    // the safe; the accountant is refused. The drawer's expected cash then includes it.
    // uat.30 N-2: in every edition (outside Simple without new refusals; see cashDrawer.counterCashSource).
    if (opts.counterCash) {
      const cash = await cashAccountIds(client, tenantId);
      const source = cash.chartIds.has(String(cashBankAccId))
        ? await counterCashSource(client, tenantId, opts.counterCash.userId, opts.counterCash.role, opts.counterCash.request ?? null, 'supplier')
        : null;
      if (source) {
        if (source.kind === 'drawer') {
          const sup = (await client.query(`SELECT name FROM shop_vendors WHERE tenant_id = $1 AND id = $2`, [tenantId, data.supplierId]))[0];
          await client.query(
            `INSERT INTO shift_expenses (tenant_id, shift_id, amount, description, recorded_by, supplier_payment_id) VALUES ($1, $2, $3, $4, $5, $6)`,
            [tenantId, source.shift.id, data.amount, `Paid to ${sup?.name ?? 'supplier'} (${ref})`, opts.counterCash.userId ?? opts.createdBy, paymentId]
          );
          await client.query(`UPDATE supplier_payments SET cash_source = 'drawer', shift_id = $3 WHERE id = $1 AND tenant_id = $2`, [paymentId, tenantId, source.shift.id]);
        } else {
          await client.query(`UPDATE supplier_payments SET cash_source = 'safe', cash_note = $3 WHERE id = $1 AND tenant_id = $2`, [paymentId, tenantId, source.note]);
          await routeJournalToSafe(client, tenantId, journalId);
        }
      }
    }

    return paymentId;
  }

  /** When posting with Paid/Partial, create a linked supplier_payments row after the bill is posted. */
  private async recordInitialBillPaymentIfAny(
    client: any,
    tenantId: string,
    billId: string,
    data: CreatePurchaseBillInput
  ): Promise<void> {
    const amount = this.paidAmountAtPurchase(data);
    if (amount <= 0) return;
    if (data.paymentStatus !== 'Paid' && data.paymentStatus !== 'Partial') return;

    const {method:paymentMethod}=await this.resolveSupplierPaymentCredit(client,tenantId,data,data.counterCash);
    await this.applySupplierPaymentInTransaction(client, tenantId, {
      supplierId: data.supplierId,
      amount,
      paymentMethod,
      chartAccountId: data.chartAccountId,
      bankAccountId: data.bankAccountId,
      paymentDate: data.billDate,
      reference: `Pay-${data.billNumber}`,
      notes: data.notes?.trim() ? `Payment at purchase — ${data.notes.trim()}` : 'Payment at purchase',
      allocations: [{ purchaseBillId: billId, amount }],
    }, { counterCash: data.counterCash ?? null });
  }

  /**
   * Inserts posted purchase lines, updates inventory / batches / movements, posts purchase to AP.
   * Caller must have inserted the purchase_bills row with is_posted true (or is about to flip after — not used here).
   */
  private async applyPostedPurchaseReceipt(
    client: any,
    tenantId: string,
    billId: string,
    data: CreatePurchaseBillInput,
    warehouseId: string
  ): Promise<void> {
    let lineIndex = 0;
    for (const item of data.items) {
      lineIndex += 1;
      const batchNo =
        (item.batchNo && String(item.batchNo).trim()) || `B-${data.billNumber}-${lineIndex}`;
      const expiryDate = String(item.expiryDate).trim().slice(0, 10);

      // WP-17: keep the product's cost before this receipt, so a later reversal can explain its cost change.
      const prevCostRows = await client.query(
        'SELECT average_cost, cost_price FROM shop_products WHERE id = $1 AND tenant_id = $2',
        [item.productId, tenantId]
      );
      await client.query(
        `INSERT INTO purchase_bill_items (tenant_id, purchase_bill_id, product_id, quantity, unit_cost, tax_amount, subtotal, expiry_date, batch_no,
           prev_average_cost, prev_cost_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11)`,
        [
          tenantId,
          billId,
          item.productId,
          item.quantity,
          item.unitCost,
          item.taxAmount || 0,
          item.subtotal,
          expiryDate,
          batchNo,
          prevCostRows[0]?.average_cost ?? null,
          prevCostRows[0]?.cost_price ?? null,
        ]
      );

      const totalCost = item.quantity * item.unitCost;
      const invRows = await client.query(
        `SELECT quantity_on_hand FROM shop_inventory
         WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 LIMIT 1`,
        [tenantId, item.productId, warehouseId]
      );

      let newQty: number;
      let newAvgCost: number;
      let unbatched: { qty: number; cost: number } | null = null; // uat.30 N-3
      if (invRows.length === 0) {
        await client.query(
          `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (tenant_id, product_id, warehouse_id)
           DO UPDATE SET quantity_on_hand = shop_inventory.quantity_on_hand + $4, updated_at = NOW()`,
          [tenantId, item.productId, warehouseId, item.quantity]
        );
        newQty = item.quantity;
        newAvgCost = item.unitCost;
      } else {
        const oldQty = parseFloat(invRows[0].quantity_on_hand) || 0;
        const prodRows = await client.query(
          'SELECT average_cost, cost_price FROM shop_products WHERE id = $1 AND tenant_id = $2',
          [item.productId, tenantId]
        );
        const oldCost =
          prodRows[0]?.average_cost != null && Number(prodRows[0].average_cost) > 0
            ? Number(prodRows[0].average_cost)
            : Number(prodRows[0]?.cost_price) || 0;
        newQty = oldQty + item.quantity;
        newAvgCost = newQty > 0 ? (oldQty * oldCost + item.quantity * item.unitCost) / newQty : item.unitCost;
        if (oldQty > 0) unbatched = { qty: oldQty, cost: oldCost };

        await client.query(
          `UPDATE shop_inventory SET quantity_on_hand = quantity_on_hand + $1, updated_at = NOW()
           WHERE tenant_id = $2 AND product_id = $3 AND warehouse_id = $4`,
          [item.quantity, tenantId, item.productId, warehouseId]
        );
      }

      await client.query(
        `UPDATE shop_products SET average_cost = $1, cost_price = $2, updated_at = NOW()
         WHERE id = $3 AND tenant_id = $4`,
        [newAvgCost, item.unitCost, item.productId, tenantId]
      );

      // uat.30 N-3: the first batch of a product in a warehouse. Units already on hand (an opening entry, an adjustment, a
      // return or transfer before any batch) become one opening batch first, at the product cost they were booked at (the
      // existing rule for unbatched stock, UAT25 I-02); otherwise only batches are sellable and those units are stranded.
      // No expiry, so dated batches sell first (FEFO). Its value equals what 11301 holds for those units; nothing is posted.
      if (unbatched) {
        const anyBatch = await client.query(
          'SELECT 1 FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 LIMIT 1',
          [tenantId, item.productId, warehouseId]
        );
        if (!anyBatch.length) {
          await client.query(
            `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
             VALUES ($1, $2, $3, $4, NULL, $5, $5, $6, NULL)`,
            [tenantId, item.productId, warehouseId, `OPENING-${data.billNumber}`, unbatched.qty, unbatched.cost]
          );
        }
      }

      await insertPurchaseBatch(
        client,
        tenantId,
        item.productId,
        warehouseId,
        billId,
        item.quantity,
        item.unitCost,
        expiryDate,
        batchNo
      );

      await client.query(
        `INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, user_id, unit_cost, total_cost)
         VALUES ($1, $2, $3, 'Purchase', $4, $5, $6, $7, $8)`,
        [
          tenantId,
          item.productId,
          warehouseId,
          item.quantity,
          billId,
          data.userId || null,
          item.unitCost,
          totalCost,
        ]
      );
    }

    await this.postPurchaseToAccounting(client, tenantId, billId, data);
  }

  private isPostedBillRow(row: { is_posted?: boolean | null | number }): boolean {
    const v = row.is_posted as unknown;
    if (v === false || v === 0) return false;
    return true;
  }

  private async getOrCreateAccount(
    client: any,
    tenantId: string,
    name: string,
    type: 'Asset' | 'Liability' | 'Equity' | 'Income' | 'Expense',
    code: string
  ): Promise<string> {
    return getAccountingService().getOrCreateAccountByCode(tenantId, code, name, type, client);
  }

  /**
   * Create purchase bill. Use `saveAsDraft` to persist header/lines only; inventory and books update when posted.
   */
  async createPurchaseBill(tenantId: string, data: CreatePurchaseBillInput): Promise<string> {
    const asDraft = Boolean(data.saveAsDraft);
    this.validateBillAmounts(data);
    if (asDraft) {
      if (data.items?.length) this.validateDraftPurchaseItems(data.items);
    } else {
      if (!data.items?.length) throw new Error('Purchase bill must have at least one line item');
      this.validatePurchaseItemsForBatches(data.items);
    }

    const billId = await this.db.transaction(async (client) => {
      if (asDraft) {
        const balanceDue = data.totalAmount;
        const billRes = await client.query(
          `INSERT INTO purchase_bills (
            tenant_id, supplier_id, bill_number, bill_date, due_date,
            subtotal, tax_total, total_amount, paid_amount, balance_due, status, notes,
            initial_payment_bank_account_id, is_posted
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, 'Draft', $10, NULL, FALSE) RETURNING id`,
          [
            tenantId,
            data.supplierId,
            data.billNumber,
            data.billDate,
            data.dueDate || null,
            data.subtotal,
            data.taxTotal,
            data.totalAmount,
            balanceDue,
            data.notes || null,
          ]
        );
        const newId = billRes[0].id as string;
        let lineIndex = 0;
        for (const item of data.items || []) {
          lineIndex += 1;
          const batchNo =
            (item.batchNo && String(item.batchNo).trim()) || `B-${data.billNumber}-${lineIndex}`;
          const expRaw = item.expiryDate?.trim();
          const expiryDate = expRaw ? expRaw.slice(0, 10) : null;
          await client.query(
            `INSERT INTO purchase_bill_items (tenant_id, purchase_bill_id, product_id, quantity, unit_cost, tax_amount, subtotal, expiry_date, batch_no)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9)`,
            [
              tenantId,
              newId,
              item.productId,
              item.quantity,
              item.unitCost,
              item.taxAmount || 0,
              item.subtotal,
              expiryDate,
              batchNo,
            ]
          );
        }
        await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
        return newId;
      }

      const newId = await this.createPostedBillInTransaction(client, tenantId, data, { createdBy: data.userId ?? null });
      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
      this.bumpInventoryCaches(tenantId);
      return newId;
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return billId;
  }

  /**
   * Posted bill inside the caller's transaction: header, receipt (stock, batches, movements, GL) and any
   * payment at purchase. Used by createPurchaseBill and by the corrections engine (corrected bill <ref>-A).
   */
  async createPostedBillInTransaction(
    client: any,
    tenantId: string,
    data: CreatePurchaseBillInput,
    opts: { createdBy?: string | null; correctedFromId?: string | null } = {}
  ): Promise<string> {
    this.validateBillAmounts(data);
    const warehouseId = await this.receiptLocation(client,tenantId,data);
    const billRes = await client.query(
      `INSERT INTO purchase_bills (
        tenant_id, supplier_id, bill_number, bill_date, due_date,
        subtotal, tax_total, total_amount, paid_amount, balance_due, status, notes, initial_payment_bank_account_id, is_posted,
        warehouse_id, created_by, corrected_from_id, correction_status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, 'Posted', $10, NULL, TRUE, $11, $12, $13, $14) RETURNING id`,
      [
        tenantId,
        data.supplierId,
        data.billNumber,
        data.billDate,
        data.dueDate || null,
        data.subtotal,
        data.taxTotal,
        data.totalAmount,
        data.totalAmount,
        data.notes || null,
        warehouseId,
        opts.createdBy ?? null,
        opts.correctedFromId ?? null,
        opts.correctedFromId ? 'correction' : null,
      ]
    );
    const newId = billRes[0].id as string;
    await this.applyPostedPurchaseReceipt(client, tenantId, newId, data, warehouseId);
    await this.recordInitialBillPaymentIfAny(client, tenantId, newId, data);
    return newId;
  }

  /**
   * Post a draft bill: receive stock into inventory, record batches/movements, post accounting.
   */
  async postPurchaseBill(tenantId: string, billId: string, data: CreatePurchaseBillInput): Promise<void> {
    if (!data.items?.length) throw new Error('Purchase bill must have at least one line item');
    this.validatePurchaseItemsForBatches(data.items);
    this.validateBillAmounts(data);

    await this.db.transaction(async (client) => {
      // Serialize draft posting, editing and deletion before testing is_posted.
      const billRows = await client.query(
        `SELECT id, supplier_id, bill_number, paid_amount, is_posted FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, billId]
      );
      if (billRows.length === 0) throw new Error('Purchase bill not found');
      const row = billRows[0];
      if (this.isPostedBillRow(row)) {
        throw new Error('This bill is already posted.');
      }
      if (String(row.supplier_id) !== String(data.supplierId)) {
        throw new Error('Supplier does not match this bill.');
      }
      const paidAmount = parseFloat(row.paid_amount) || 0;
      if (paidAmount > 0) {
        throw new Error('Cannot post: this bill already has payments recorded.');
      }
      const linked = await client.query(
        `SELECT 1 FROM purchase_bill_payments WHERE tenant_id = $1 AND purchase_bill_id = $2 LIMIT 1`,
        [tenantId, billId]
      );
      if (linked.length > 0) {
        throw new Error('Cannot post: supplier payments are linked to this bill.');
      }

      await client.query(
        `UPDATE purchase_bills SET
          bill_number = $1, bill_date = $2, due_date = $3, notes = $4,
          subtotal = $5, tax_total = $6, total_amount = $7,
          paid_amount = 0, balance_due = $8, status = 'Posted',
          initial_payment_bank_account_id = NULL, is_posted = TRUE, updated_at = NOW()
         WHERE id = $9 AND tenant_id = $10`,
        [
          data.billNumber,
          data.billDate,
          data.dueDate ?? null,
          data.notes ?? null,
          data.subtotal,
          data.taxTotal,
          data.totalAmount,
          data.totalAmount,
          billId,
          tenantId,
        ]
      );

      await client.query('DELETE FROM purchase_bill_items WHERE tenant_id = $1 AND purchase_bill_id = $2', [
        tenantId,
        billId,
      ]);

      const warehouseId = await this.receiptLocation(client,tenantId,data);
      await client.query('UPDATE purchase_bills SET warehouse_id=$1 WHERE tenant_id=$2 AND id=$3',[warehouseId,tenantId,billId]);
      await this.applyPostedPurchaseReceipt(client, tenantId, billId, data, warehouseId);
      await this.recordInitialBillPaymentIfAny(client, tenantId, billId, data);
      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
      this.bumpInventoryCaches(tenantId);
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
  }

  private async postPurchaseToAccounting(
    client: any,
    tenantId: string,
    billId: string,
    data: CreatePurchaseBillInput
  ): Promise<void> {
    const invAccId = await this.getOrCreateAccount(
      client,
      tenantId,
      'Merchandise Inventory',
      'Asset',
      COA.MERCHANDISE_INVENTORY
    );
    const apAccId = await this.getOrCreateAccount(
      client,
      tenantId,
      'Trade Payables (Suppliers)',
      'Liability',
      COA.TRADE_PAYABLES
    );

    const ref = `PB-${data.billNumber}`;
    const journalRes = await client.query(
      `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
       VALUES ($1, $2, $3, $4, 'Purchases', $5, 'Posted') RETURNING id`,
      [tenantId, data.billDate, ref, `Purchase ${data.billNumber}`, billId]
    );
    const journalId = journalRes[0].id;

    const totalAmount = data.totalAmount;

    // Debit Inventory (asset increase)
    await client.query(
      `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
       VALUES ($1, $2, $3, $4, 0)`,
      [tenantId, journalId, invAccId, totalAmount]
    );
    // Credit Accounts Payable (full liability at purchase; cash/AP settlement via supplier_payments)
    await client.query(
      `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
       VALUES ($1, $2, $3, 0, $4)`,
      [tenantId, journalId, apAccId, totalAmount]
    );
  }

  /**
   * Full update of purchase bill: line items, totals, metadata.
   * Draft bills: no inventory/accounting. Posted bills: reverses and re-posts unless payments exist.
   */
  async updatePurchaseBill(
    tenantId: string,
    billId: string,
    data: {
      billNumber: string;
      billDate: string;
      dueDate?: string;
      notes?: string;
      items: PurchaseBillItemInput[];
      subtotal: number;
      taxTotal: number;
      totalAmount: number;
    }
  ): Promise<void> {
    await this.db.transaction(async (client) => {
      const billRows = await client.query(
        `SELECT id, bill_number, total_amount, paid_amount, balance_due, status, initial_payment_bank_account_id, is_posted
         FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, billId]
      );
      if (billRows.length === 0) throw new Error('Purchase bill not found');
      const bill = billRows[0];
      const posted = this.isPostedBillRow(bill);

      if (!posted) {
        this.validateBillAmounts(data as Partial<CreatePurchaseBillInput>);
        if (data.items?.length) this.validateDraftPurchaseItems(data.items);
        const balanceDue = data.totalAmount;
        await client.query(
          `UPDATE purchase_bills SET
            bill_number = $1, bill_date = $2, due_date = $3, notes = $4,
            subtotal = $5, tax_total = $6, total_amount = $7, balance_due = $8, status = 'Draft', updated_at = NOW()
           WHERE id = $9 AND tenant_id = $10`,
          [
            data.billNumber,
            data.billDate,
            data.dueDate ?? null,
            data.notes ?? null,
            data.subtotal,
            data.taxTotal,
            data.totalAmount,
            balanceDue,
            billId,
            tenantId,
          ]
        );
        await client.query('DELETE FROM purchase_bill_items WHERE tenant_id = $1 AND purchase_bill_id = $2', [
          tenantId,
          billId,
        ]);
        let lineIndex = 0;
        for (const item of data.items || []) {
          lineIndex += 1;
          const batchNo =
            (item.batchNo && String(item.batchNo).trim()) || `B-${data.billNumber}-${lineIndex}`;
          const expRaw = item.expiryDate?.trim();
          const expiryDate = expRaw ? expRaw.slice(0, 10) : null;
          await client.query(
            `INSERT INTO purchase_bill_items (tenant_id, purchase_bill_id, product_id, quantity, unit_cost, tax_amount, subtotal, expiry_date, batch_no)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9)`,
            [
              tenantId,
              billId,
              item.productId,
              item.quantity,
              item.unitCost,
              item.taxAmount || 0,
              item.subtotal,
              expiryDate,
              batchNo,
            ]
          );
        }
        await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
        return;
      }

      throw postedBillError(billId, bill.bill_number);
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
  }

  /**
   * Delete purchase bill. Fails if any supplier payments are allocated to this bill.
   * Reverses accounting (journal reversal), bank balance (if initial payment), and inventory.
   */
  async deletePurchaseBill(tenantId: string, billId: string): Promise<void> {
    await this.db.transaction(async (client) => {
      const billRows = await client.query(
        `SELECT id, bill_number, is_posted FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, billId]
      );
      if (billRows.length === 0) throw new Error('Purchase bill not found');
      const bill = billRows[0];
      if (this.isPostedBillRow(bill)) throw postedBillError(billId, bill.bill_number);
      const linked = await client.query(
        'SELECT 1 FROM purchase_bill_payments WHERE tenant_id = $1 AND purchase_bill_id = $2 LIMIT 1',
        [tenantId, billId]
      );
      if (linked.length > 0) {
        throw new Error('Cannot delete bill: it has supplier payments applied.');
      }
      await client.query('DELETE FROM purchase_bill_items WHERE tenant_id = $1 AND purchase_bill_id = $2', [tenantId, billId]);
      await client.query('DELETE FROM purchase_bills WHERE tenant_id = $1 AND id = $2', [tenantId, billId]);
      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
  }

  /**
   * Record supplier payment: allocations to bills + journal (Debit AP, Credit Cash/Bank).
   */
  async recordSupplierPayment(tenantId: string, data: SupplierPaymentInput, opts: { counterCash?: CounterCashInput } = {}): Promise<string> {
    const paymentId = await this.db.transaction(async (client) => {
      const id = await this.applySupplierPaymentInTransaction(client, tenantId, data, { counterCash: opts.counterCash ?? null });
      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
      return id;
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return paymentId;
  }

  /**
   * Set Posted | Partial | Paid from current paid_amount / balance_due for posted purchase bills.
   */
  async recalcPostedBillPaymentStatuses(client: any, tenantId: string, billIds: string[]): Promise<void> {
    const ids = [...new Set(billIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return;
    const ph = ids.map((_, i) => `$${i + 2}`).join(', ');
    await client.query(
      `UPDATE purchase_bills
       SET status = CASE
         WHEN balance_due <= 0 THEN 'Paid'
         WHEN paid_amount > 0 THEN 'Partial'
         ELSE 'Posted'
       END,
       updated_at = NOW()
       WHERE tenant_id = $1 AND is_posted = TRUE AND (correction_status IS NULL OR correction_status = 'correction') AND id IN (${ph})`,
      [tenantId, ...ids]
    );
  }

  /**
   * Posted supplier payments are corrected (reverse or edit), never changed in place (WP-17 owner decision 1).
   */
  async updateSupplierPayment(tenantId: string, paymentId: string, _data: SupplierPaymentInput): Promise<void> {
    throw await this.postedPaymentError(tenantId, paymentId);
  }

  async deleteSupplierPayment(tenantId: string, paymentId: string): Promise<void> {
    throw await this.postedPaymentError(tenantId, paymentId);
  }

  private async postedPaymentError(tenantId: string, paymentId: string): Promise<Error> {
    const rows = await this.db.query('SELECT reference FROM supplier_payments WHERE tenant_id = $1 AND id = $2', [tenantId, paymentId]);
    if (rows.length === 0) return new Error('Supplier payment not found');
    const ref = rows[0].reference || 'This supplier payment';
    return new UseCorrectionsError(
      'supplier_payment',
      paymentId,
      `${ref} is posted, so it can no longer be edited or deleted here. Open Purchases, find the payment and choose Correct… to reverse it or record a corrected payment. The original stays on record.`
    );
  }


  async getPurchaseBills(tenantId: string, supplierId?: string) {
    let sql = `
      SELECT pb.*, v.name as supplier_name
      FROM purchase_bills pb
      JOIN shop_vendors v ON pb.supplier_id = v.id AND v.tenant_id = $1
      WHERE pb.tenant_id = $1
    `;
    const params: any[] = [tenantId];
    if (supplierId) {
      sql += ` AND pb.supplier_id = $2`;
      params.push(supplierId);
    }
    sql += ` ORDER BY pb.bill_date DESC, pb.created_at DESC`;
    return this.db.query(sql, params);
  }

  async getPurchaseBillById(tenantId: string, billId: string) {
    const bills = await this.db.query(
      `SELECT pb.*, v.name as supplier_name, v.contact_no as supplier_phone
       FROM purchase_bills pb
       JOIN shop_vendors v ON pb.supplier_id = v.id AND v.tenant_id = $1
       WHERE pb.tenant_id = $1 AND pb.id = $2`,
      [tenantId, billId]
    );
    if (bills.length === 0) return null;
    const items = await this.db.query(
      `SELECT pbi.*, p.name as product_name, p.sku
       FROM purchase_bill_items pbi
       JOIN shop_products p ON pbi.product_id = p.id AND p.tenant_id = $1
       WHERE pbi.tenant_id = $1 AND pbi.purchase_bill_id = $2`,
      [tenantId, billId]
    );
    return { ...bills[0], items };
  }

  async getSupplierLedger(tenantId: string, supplierId?: string) {
    const purchases = await this.db.query(
      `SELECT pb.id, pb.supplier_id, pb.bill_number, pb.bill_date, pb.due_date, pb.total_amount, pb.paid_amount, pb.balance_due, pb.status,
              v.name as supplier_name
       FROM purchase_bills pb
       JOIN shop_vendors v ON pb.supplier_id = v.id AND v.tenant_id = $1
       WHERE pb.tenant_id = $1 AND pb.is_posted = TRUE ${supplierId ? 'AND pb.supplier_id = $2' : ''}
       ORDER BY pb.bill_date DESC`,
      supplierId ? [tenantId, supplierId] : [tenantId]
    );

    const paymentRows = await this.db.query(
      `SELECT sp.id, sp.supplier_id, sp.amount, sp.payment_method, sp.payment_date, sp.reference,
              v.name as supplier_name
       FROM supplier_payments sp
       JOIN shop_vendors v ON sp.supplier_id = v.id AND v.tenant_id = $1
       WHERE sp.tenant_id = $1 ${supplierId ? 'AND sp.supplier_id = $2' : ''}
       ORDER BY sp.payment_date DESC, sp.created_at DESC, sp.id DESC`,
      supplierId ? [tenantId, supplierId] : [tenantId]
    );

    // Resolve links by the two source IDs, never by vendor name or reference.
    const allocations=await this.db.query(
      `SELECT a.supplier_payment_id, a.purchase_bill_id, a.amount
       FROM purchase_bill_payments a
       JOIN supplier_payments s ON s.tenant_id=a.tenant_id AND s.id=a.supplier_payment_id
       JOIN purchase_bills b ON b.tenant_id=a.tenant_id AND b.id=a.purchase_bill_id AND b.supplier_id=s.supplier_id
       WHERE a.tenant_id=$1 AND b.is_posted=TRUE ${supplierId?'AND s.supplier_id=$2':''}
       ORDER BY a.supplier_payment_id,a.purchase_bill_id`,supplierId?[tenantId,supplierId]:[tenantId]);

    const outstandingBySupplier: Record<string, number> = {};
    for (const p of purchases) {
      const sid = p.supplier_id || (p as any).supplier_id;
      if (!sid) continue;
      outstandingBySupplier[sid] = (outstandingBySupplier[sid] || 0) + parseFloat(p.balance_due || 0);
    }

    // WP-17: payment amounts not applied to any bill (e.g. after the bill they paid was reversed) are the
    // supplier's credit with the shop. Additive field; outstandingBySupplier is unchanged.
    const unappliedRows = await this.db.query(
      `SELECT sp.supplier_id,
              COALESCE(SUM(sp.amount), 0) - COALESCE(SUM(a.applied), 0) AS unapplied
       FROM supplier_payments sp
       LEFT JOIN (
         SELECT supplier_payment_id, SUM(amount) AS applied FROM purchase_bill_payments WHERE tenant_id = $1 GROUP BY supplier_payment_id
       ) a ON a.supplier_payment_id = sp.id
       WHERE sp.tenant_id = $1 ${supplierId ? 'AND sp.supplier_id = $2' : ''}
       GROUP BY sp.supplier_id`,
      supplierId ? [tenantId, supplierId] : [tenantId]
    );
    const unappliedCreditBySupplier: Record<string, number> = {};
    for (const r of unappliedRows as any[]) {
      const v = Math.round((parseFloat(r.unapplied) || 0) * 100) / 100;
      if (Math.abs(v) >= 0.005) unappliedCreditBySupplier[r.supplier_id] = v;
    }

    return {
      timeZone: await resolveTenantTimezone(tenantId),
      purchases,
      payments: paymentRows,
      allocations,
      outstandingBySupplier,
      unappliedCreditBySupplier,
    };
  }

  async getAPAgingReport(tenantId: string) {
    const rows = await this.db.query(
      `SELECT pb.supplier_id, v.name as supplier_name,
              pb.id as bill_id, pb.bill_number, pb.bill_date, pb.total_amount, pb.paid_amount, pb.balance_due,
              pb.due_date
       FROM purchase_bills pb
       JOIN shop_vendors v ON pb.supplier_id = v.id AND v.tenant_id = $1
       WHERE pb.tenant_id = $1 AND pb.balance_due > 0 AND pb.status != 'Cancelled' AND pb.is_posted = TRUE
       ORDER BY pb.due_date ASC NULLS LAST, pb.bill_date ASC`,
      [tenantId]
    );

    const zone=await resolveTenantTimezone(tenantId);
    const calendar = new Intl.DateTimeFormat('sv-SE',{timeZone:zone});
    const ymd=(d:string|Date)=>typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d) ? d : calendar.format(new Date(d));
    const now=Date.parse(todayYmdInTimezone(zone));
    const buckets = { current: 0, days30: 0, days60: 0, days90Plus: 0 };
    const byBucket: Record<string, any[]> = {
      current: [],
      days30: [],
      days60: [],
      days90Plus: [],
    };

    for (const r of rows) {
      r.due_date=r.due_date?ymd(r.due_date):null;
      r.bill_date=ymd(r.bill_date);
      r.days_overdue=r.due_date?Math.max(0,(now-Date.parse(r.due_date))/86400000):null;
      const balance = parseFloat(r.balance_due) || 0;
      if (balance <= 0) continue;
      const days = r.days_overdue??0;

      if (days <= 0) {
        buckets.current += balance;
        byBucket.current.push(r);
      } else if (days <= 30) {
        buckets.days30 += balance;
        byBucket.days30.push(r);
      } else if (days <= 60) {
        buckets.days60 += balance;
        byBucket.days60.push(r);
      } else {
        buckets.days90Plus += balance;
        byBucket.days90Plus.push(r);
      }
    }

    const pipelineRows = await this.db.query(
      `SELECT
        COUNT(*) FILTER (WHERE status = 'Draft')::int AS draft_count,
        COUNT(*) FILTER (WHERE status = 'Partial' AND balance_due > 0)::int AS partial_open_count,
        COUNT(*) FILTER (WHERE status IN ('Posted', 'Partial') AND balance_due > 0 AND is_posted = TRUE)::int AS open_posted_count
       FROM purchase_bills
       WHERE tenant_id = $1 AND status != 'Cancelled'`,
      [tenantId]
    );
    const pr = pipelineRows[0] || {};

    return {
      timeZone: zone,
      asOf: new Date(now).toISOString().slice(0,10),
      summary: buckets,
      totalOutstanding: buckets.current + buckets.days30 + buckets.days60 + buckets.days90Plus,
      byBucket,
      rows,
      pipeline: {
        draftCount: parseInt(String(pr.draft_count ?? 0), 10) || 0,
        partialOpenCount: parseInt(String(pr.partial_open_count ?? 0), 10) || 0,
        openPostedCount: parseInt(String(pr.open_posted_count ?? 0), 10) || 0,
      },
    };
  }

  async getInventoryValuationReport(tenantId: string) {
    const rows = await this.db.query(
      // uat.30 N-4: valued at the cost the books hold the stock at (batches at their cost; stockValue.ts); the unit cost
      // shown is that value per unit on hand (the product cost when nothing is on hand).
      `SELECT p.id, p.name, p.sku, p.unit, p.reorder_point, p.category_id,
              COALESCE(SUM(v.qty), 0) as quantity_on_hand,
              CASE WHEN COALESCE(SUM(v.qty), 0) > 0 THEN ROUND(SUM(v.value) / SUM(v.qty), 4)
                   ELSE COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0) END as unit_cost,
              ROUND(COALESCE(SUM(v.value), 0), 2) as total_value
       FROM shop_products p
       LEFT JOIN (${stockValueRows('$1')}) v ON v.product_id = p.id
       WHERE p.tenant_id = $1 AND p.is_active = TRUE
       GROUP BY p.id, p.name, p.sku, p.unit, p.reorder_point, p.category_id, p.average_cost, p.cost_price
       ORDER BY total_value DESC NULLS LAST`,
      [tenantId]
    );

    let totalValue = 0;
    const list = rows.map((r: any) => {
      const qty = parseFloat(r.quantity_on_hand) || 0;
      const cost = parseFloat(r.unit_cost) || 0;
      const value = qty * cost;
      totalValue += value;
      return {
        ...r,
        quantity_on_hand: qty,
        unit_cost: cost,
        total_value: value,
      };
    });

    return { items: list, totalValue };
  }

  async getSupplierPayments(tenantId: string, supplierId?: string) {
    let sql = `
      SELECT sp.*, v.name as supplier_name
      FROM supplier_payments sp
      JOIN shop_vendors v ON sp.supplier_id = v.id AND v.tenant_id = $1
      WHERE sp.tenant_id = $1
    `;
    const params: any[] = [tenantId];
    if (supplierId) {
      sql += ` AND sp.supplier_id = $2`;
      params.push(supplierId);
    }
    sql += ` ORDER BY sp.payment_date DESC`;
    const payments = await this.db.query(sql, params);
    if (!payments.length) return payments;

    const ids = (payments as any[]).map((p) => p.id).filter(Boolean);
    if (ids.length === 0) return payments;

    const idPlaceholders = ids.map((_, idx) => `$${idx + 2}`).join(', ');
    const allocSql = `
      SELECT pbp.supplier_payment_id AS supplier_payment_id, pb.bill_number AS bill_number
      FROM purchase_bill_payments pbp
      JOIN purchase_bills pb ON pb.id = pbp.purchase_bill_id AND pb.tenant_id = pbp.tenant_id
      WHERE pbp.tenant_id = $1 AND pbp.supplier_payment_id IN (${idPlaceholders})
        -- WP-17: only applications still in force (a cancelled one has a linked negative row)
        AND pbp.amount > 0
        AND NOT EXISTS (SELECT 1 FROM purchase_bill_payments r WHERE r.tenant_id = pbp.tenant_id AND r.reverses_id = pbp.id)
      ORDER BY pb.bill_number ASC
    `;
    const allocRows = await this.db.query(allocSql, [tenantId, ...ids]);

    const byPay = new Map<string, string[]>();
    for (const r of allocRows as any[]) {
      const pid = r.supplier_payment_id;
      const bn = r.bill_number;
      if (!pid || bn == null || bn === '') continue;
      if (!byPay.has(pid)) byPay.set(pid, []);
      const arr = byPay.get(pid)!;
      const s = String(bn);
      if (!arr.includes(s)) arr.push(s);
    }

    const coaSql = `
      SELECT je.source_id AS payment_id, a.id, ${fundingNameSql('a')} AS name, a.code
      FROM ledger_entries le
      JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
      JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
      WHERE le.tenant_id = $1 AND je.source_module = 'Purchases'
        AND je.source_id IN (${idPlaceholders})
        AND le.credit > 0 AND a.type = 'Asset'
    `;
    const coaRows = await this.db.query(coaSql, [tenantId, ...ids]);
    const coaByPay = new Map<string, { id: string; name: string; code: string | null }>();
    for (const r of coaRows as any[]) {
      if (!coaByPay.has(r.payment_id)) {
        coaByPay.set(r.payment_id, { id: r.id, name: r.name, code: r.code });
      }
    }

    return (payments as any[]).map((p) => {
      const coa = coaByPay.get(p.id);
      return {
        ...p,
        allocated_bill_numbers: byPay.get(p.id)?.join(', ') ?? '',
        payment_chart_account_id: coa?.id ?? null,
        payment_chart_account_name: coa?.name ?? null,
        payment_chart_account_code: coa?.code ?? null,
      };
    });
  }

  async getSupplierPaymentById(tenantId: string, paymentId: string) {
    const payments = await this.db.query(
      `SELECT sp.*, v.name as supplier_name
       FROM supplier_payments sp
       JOIN shop_vendors v ON sp.supplier_id = v.id AND v.tenant_id = $1
       WHERE sp.tenant_id = $1 AND sp.id = $2`,
      [tenantId, paymentId]
    );
    if (payments.length === 0) return null;
    const allocations = await this.db.query(
      `SELECT pbp.purchase_bill_id, pbp.amount, pb.bill_number
       FROM purchase_bill_payments pbp
       JOIN purchase_bills pb ON pb.id = pbp.purchase_bill_id AND pb.tenant_id = pbp.tenant_id
       WHERE pbp.tenant_id = $1 AND pbp.supplier_payment_id = $2
         -- WP-17: only applications still in force
         AND pbp.amount > 0
         AND NOT EXISTS (SELECT 1 FROM purchase_bill_payments r WHERE r.tenant_id = pbp.tenant_id AND r.reverses_id = pbp.id)`,
      [tenantId, paymentId]
    );
    let paymentChartAccountId: string | null = null;
    let paymentChartAccountName: string | null = null;
    let paymentChartAccountCode: string | null = null;
    if (payments[0].bank_account_id) {
      const bankCoa = await this.db.query(
        `SELECT sba.chart_account_id, COALESCE(NULLIF(trim(sba.name),''), a.name) AS name, a.code
         FROM shop_bank_accounts sba
         LEFT JOIN accounts a ON a.id = sba.chart_account_id AND a.tenant_id = sba.tenant_id
         WHERE sba.id = $1 AND sba.tenant_id = $2`,
        [payments[0].bank_account_id, tenantId]
      );
      if (bankCoa.length > 0 && bankCoa[0].chart_account_id) {
        paymentChartAccountId = bankCoa[0].chart_account_id;
        paymentChartAccountName = bankCoa[0].name;
        paymentChartAccountCode = bankCoa[0].code;
      }
    }
    if (!paymentChartAccountId) {
      const creditLine = await this.db.query(
        `SELECT a.id, ${fundingNameSql('a')} AS name, a.code
         FROM ledger_entries le
         JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
         JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
         WHERE le.tenant_id = $1 AND je.source_module = 'Purchases' AND je.source_id = $2
           AND le.credit > 0 AND a.type = 'Asset'
         ORDER BY le.credit DESC
         LIMIT 1`,
        [tenantId, paymentId]
      );
      if (creditLine.length > 0) {
        paymentChartAccountId = creditLine[0].id;
        paymentChartAccountName = creditLine[0].name;
        paymentChartAccountCode = creditLine[0].code;
      }
    }
    return {
      ...payments[0],
      payment_chart_account_id: paymentChartAccountId,
      payment_chart_account_name: paymentChartAccountName,
      payment_chart_account_code: paymentChartAccountCode,
      allocations: allocations.map((a: any) => ({
        purchaseBillId: a.purchase_bill_id,
        amount: parseFloat(a.amount) || 0,
        bill_number: a.bill_number,
      })),
    };
  }

  async getBillsWithBalance(tenantId: string, supplierId: string) {
    return this.db.query(
      `SELECT id, bill_number, bill_date, total_amount, paid_amount, balance_due, status
       FROM purchase_bills
       WHERE tenant_id = $1 AND supplier_id = $2 AND balance_due > 0 AND status != 'Cancelled' AND is_posted = TRUE
       ORDER BY bill_date ASC`,
      [tenantId, supplierId]
    );
  }
}

let procurementServiceInstance: ProcurementService | null = null;
export function getProcurementService(): ProcurementService {
  if (!procurementServiceInstance) {
    procurementServiceInstance = new ProcurementService();
  }
  return procurementServiceInstance;
}
