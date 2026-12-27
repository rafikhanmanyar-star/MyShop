import {dateOnly,following,requirePoster,occurrence} from './expenseSchedule.js';
import {tenantTodayYmd} from '../utils/shopTimezone.js';
import {eligible,resolveCategory,refuse,expenseHead} from './postingRoles.js';
import { getDatabaseService } from './databaseService.js';
import { getAccountingService } from './accountingService.js';
import { COA, EXPENSE_CATEGORY_TO_COA } from '../constants/accountCodes.js';
import { UseCorrectionsError } from './corrections/types.js';
import { CashDrawerRefused, cashAccountIds, counterCashSource, type CashSourceRequest } from './cashDrawer.js';
import {validateFunding,type ReservedFunds} from './fundingGuard.js';
import { routeJournalToSafe } from './safeCash.js';

const DEFAULT_CATEGORY_NAMES = [
  'Salaries', 'Rent', 'Utilities', 'Maintenance', 'Marketing', 'Transportation', 'Office Supplies', 'Miscellaneous',
];
const DEFAULT_CATEGORIES = DEFAULT_CATEGORY_NAMES.map((name, i) => ({
  name,
  code: EXPENSE_CATEGORY_TO_COA[name] || '61001',
  isSystem: true,
  sortOrder: i + 1,
}));

export type ExpensePaymentMethod = 'CASH' | 'BANK' | 'OTHER';

export interface CreateExpenseInput {
  expenseDate: string;
  /** Optional: resolved from expense account when omitted (match or auto-create category for that CoA) */
  categoryId?: string;
  dueOccurrence?: {id:string;date:string};
  /** Chart of Accounts expense account to debit */
  accountId: string;
  amount: number;
  /** Inferred from pay-from account type when omitted */
  paymentMethod?: ExpensePaymentMethod;
  payeeName?: string;
  vendorId?: string;
  description?: string;
  attachmentUrl?: string;
  branchId?: string;
  recurring?: boolean;
  referenceNumber?: string;
  taxAmount?: number;
  /** Shop cash/bank row — required for paid expenses (chart credit line) */
  paymentAccountId?: string;
  createdBy?: string;
  /**
   * WP-21 (Simple): an expense entered by a user and paid from a Cash account leaves a drawer (the open day) or, for
   * the owner with a note, the safe — the same rule as sales, refunds and khata cash. Set by the create route only.
   */
  counterCash?: { reserved?:ReservedFunds; role: string | null | undefined; request?: CashSourceRequest | null };
}

export class ExpenseService {
  private db = getDatabaseService();

  /** Ensure default expense categories exist for tenant (with Chart of Accounts links) */
  async ensureDefaultCategories(tenantId: string): Promise<void> {
    const existing = await this.db.query(
      'SELECT id FROM expense_categories WHERE tenant_id = $1 LIMIT 1',
      [tenantId]
    );
    if (existing.length > 0) return;

    // UAT26 N-1: the first Expenses visit loads several lists at once. One request seeds the defaults; the others
    // wait for it and then find them, instead of failing on a duplicate category.
    await this.db.transaction(async (client: any) => {
      if (this.db.getType() === 'postgres') {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop:expense-categories:' || $1))`, [tenantId]);
      }
      const seeded = await client.query('SELECT id FROM expense_categories WHERE tenant_id = $1 LIMIT 1', [tenantId]);
      if (seeded.length > 0) return;
      for (const cat of DEFAULT_CATEGORIES) {
        const accountId = await getAccountingService().getOrCreateAccountByCode(
          tenantId, cat.code, `${cat.name} Expense`, 'Expense', client
        );
        await client.query(
          `INSERT INTO expense_categories (tenant_id, name, account_id, is_system, sort_order)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [tenantId, cat.name, accountId, cat.isSystem, cat.sortOrder]
        );
      }
    });
  }

  /** Get or create Accounts Payable account for tenant (21101 Trade Payables) */
  private async getOrCreateAccountsPayable(tenantId: string, client: any): Promise<string> {
    return getAccountingService().getOrCreateAccountByCode(
      tenantId, COA.TRADE_PAYABLES, 'Trade Payables (Suppliers)', 'Liability', client
    );
  }

  /** Get chart account id for a bank/cash account (shop_bank_accounts.chart_account_id) */
  private async getPaymentChartAccountId(tenantId: string, paymentAccountId: string, client: any): Promise<string | null> {
    const rows = await client.query(
      `SELECT chart_account_id FROM shop_bank_accounts WHERE id = $1 AND tenant_id = $2`,
      [paymentAccountId, tenantId]
    );
    if (rows.length === 0 || rows[0].chart_account_id == null) return null;
    return rows[0].chart_account_id;
  }

  /** Create expense and post double-entry journal. CASH/BANK: Dr expense account Cr cash/bank chart. OTHER: Dr expense Cr AP */
  async createExpense(tenantId: string, input: CreateExpenseInput): Promise<any> {
    ExpenseService.validateInput(input);
    const result = await this.db.transaction(async (client: any) => {
      return this.createExpenseInTransaction(client, tenantId, input);
    });
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return result;
  }

  /** WP-17 sign rule (plan §R.3): an ordinary expense is positive; only linked reversals are negative. */
  static validateInput(input: CreateExpenseInput): void {
    if (!input.expenseDate || !input.accountId || input.amount == null || !(Number(input.amount) > 0)) {
      const err: any = new Error('Expense date, expense account, and a positive amount are required.');
      err.statusCode = 400;
      throw err;
    }
    if (input.taxAmount != null && !(Number(input.taxAmount) >= 0)) {
      const err: any = new Error('Tax amount must be zero or positive.');
      err.statusCode = 400;
      throw err;
    }
  }

  /**
   * The posting itself, inside the caller's transaction (default categories must already exist).
   * Also used by the corrections engine for a corrected expense (<ref>-A).
   */
  async createExpenseInTransaction(
    client: any,
    tenantId: string,
    input: CreateExpenseInput,
    opts: { correctedFromId?: string | null; claimedScheduleId?: string } = {}
  ): Promise<{ id: string; journalEntryId: string }> {
    ExpenseService.validateInput(input);
    {

      if(input.counterCash)await requirePoster(client,tenantId,input.createdBy);
      if(input.dueOccurrence)await occurrence(client,tenantId,input.createdBy,{...input.dueOccurrence,action:'post',category:input.categoryId,account:input.accountId,amount:input.amount,funding:input.paymentAccountId});
      const categoryId=await resolveCategory(client,tenantId,input.accountId,input.categoryId?.trim());
      if(input.attachmentUrl?.startsWith('/uploads/expense/.r8-')){
        const touched=await client.query('UPDATE expense_receipt_review SET last_activity=clock_timestamp() WHERE tenant_id=$1 AND receipt_key=$2 RETURNING first_actor',[tenantId,input.attachmentUrl]);
        if(touched.length!==1)refuse('Upload this receipt again before saving.');
      }

      const categoryNameRow = await client.query(
        `SELECT name FROM expense_categories WHERE id = $1 AND tenant_id = $2`,
        [categoryId, tenantId]
      );
      const categoryName = categoryNameRow[0]?.name || 'Expense';

      if (!categoryId) {
        const err: any = new Error('Could not resolve expense category for this account.');
        err.statusCode = 400;
        throw err;
      }

      const expenseAccountId = input.accountId;

      let pm: ExpensePaymentMethod;
      if (input.paymentMethod === 'OTHER') {
        pm = 'OTHER';
      } else if (!input.paymentAccountId) {
        const err: any = new Error('Choose the cash or bank account the expense is paid from.');
        err.statusCode = 400;
        throw err;
      } else if (input.paymentMethod === 'CASH' || input.paymentMethod === 'BANK') {
        pm = input.paymentMethod;
      } else {
        const payRows = await client.query(
          `SELECT account_type FROM shop_bank_accounts WHERE id = $1 AND tenant_id = $2`,
          [input.paymentAccountId, tenantId]
        );
        if (payRows.length === 0) {
          const err: any = new Error('Cash or bank account not found.');
          err.statusCode = 400;
          throw err;
        }
        const pt = String(payRows[0]?.account_type || 'bank').toLowerCase();
        pm = pt === 'cash' ? 'CASH' : 'BANK';
      }

      const status = pm === 'OTHER' ? 'unpaid' : 'paid';
      const ref = input.referenceNumber || `EXP-${Date.now()}`;
      const description = input.description || `${categoryName} - ${input.payeeName || 'Expense'}`;

      let creditAccountId: string;
      if (pm === 'OTHER') {
        creditAccountId = await this.getOrCreateAccountsPayable(tenantId, client);
      } else {
        const chartId = await this.getPaymentChartAccountId(tenantId, input.paymentAccountId!, client);
        if (!chartId) {
          const err: any = new Error('Payment account is not linked to Chart of Accounts.');
          err.statusCode = 400;
          throw err;
        }
        const mapping=await validateFunding(client,tenantId,chartId,input.paymentAccountId!,input.counterCash);
        if((pm==='CASH')!==(mapping.method==='Cash'))refuse('Payment account selection changed. Refresh and select again.');
        creditAccountId = chartId;
      }

      const journalRes = await client.query(
        `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
         VALUES ($1, $2, $3, $4, 'Expense', NULL, 'Posted')
         RETURNING id`,
        [tenantId, input.expenseDate, ref, description]
      );
      const journalId = journalRes[0].id;

      await client.query(
        `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
         VALUES ($1, $2, $3, $4, 0)`,
        [tenantId, journalId, expenseAccountId, input.amount]
      );
      await client.query(
        `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
         VALUES ($1, $2, $3, 0, $4)`,
        [tenantId, journalId, creditAccountId, input.amount]
      );

      const expenseRes = await client.query(
        `INSERT INTO expenses (
          tenant_id, branch_id, category_id, vendor_id, payee_name, amount,
          payment_account_id, expense_date, description, attachment_url, status,
          payment_method, reference_number, tax_amount, journal_entry_id, created_by, account_id,
          corrected_from_id, correction_status, recurring_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
        RETURNING id`,
        [
          tenantId,
          input.branchId || null,
          categoryId,
          input.vendorId || null,
          input.payeeName || null,
          input.amount,
          input.paymentAccountId || null,
          input.expenseDate,
          input.description || null,
          input.attachmentUrl || null,
          status,
          pm,
          input.referenceNumber || null,
          input.taxAmount ?? 0,
          journalId,
          input.createdBy || null,
          expenseAccountId,
          opts.correctedFromId ?? null,
          opts.correctedFromId ? 'correction' : null,
          // Only a successfully claimed schedule can supply this link. Never accept a free-form request ID.
          opts.claimedScheduleId ?? input.dueOccurrence?.id ?? null,
        ]
      );
      const expenseId = expenseRes[0].id;

      await client.query(
        `UPDATE journal_entries SET source_id = $1 WHERE id = $2 AND tenant_id = $3`,
        [expenseId, journalId, tenantId]
      );

      // uat.30 N-2: in every edition (outside Simple without new refusals; see cashDrawer.counterCashSource).
      if (input.counterCash && pm !== 'OTHER') {
        const cash = await cashAccountIds(client, tenantId);
        const source = cash.shopIds.has(String(input.paymentAccountId))
          ? await counterCashSource(client, tenantId, input.createdBy, input.counterCash.role, input.counterCash.request, 'expense')
          : null;
        if (source) {
          if (source.kind === 'drawer') {
            await client.query(
              `INSERT INTO shift_expenses (tenant_id, shift_id, amount, description, expense_category_id, recorded_by, expense_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [tenantId, source.shift.id, input.amount, description, categoryId, input.createdBy, expenseId]
            );
            await client.query(`UPDATE expenses SET cash_source = 'drawer' WHERE id = $1 AND tenant_id = $2`, [expenseId, tenantId]);
          } else {
            await client.query(`UPDATE expenses SET cash_source = 'safe', cash_note = $3 WHERE id = $1 AND tenant_id = $2`, [expenseId, tenantId, source.note]);
            // WP-21-D5: the cash left the safe, so it comes out of Cash in Safe, not the drawer's cash account.
            await routeJournalToSafe(client, tenantId, journalId);
          }
        }
      }

      // The pay-from account's stored balance follows its ledger account, as for sales and supplier payments
      // (UAT F05: expenses used to leave it unchanged).
      if (pm !== 'OTHER') {
        await client.query(
          `UPDATE shop_bank_accounts SET balance = COALESCE(balance, 0) - $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3`,
          [input.amount, input.paymentAccountId, tenantId]
        );
      }

      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);

      return { id: expenseId, journalEntryId: journalId };
    }
  }

  /** List expenses with optional filters */
  async listExpenses(tenantId: string, filters: {
    fromDate?: string;
    toDate?: string;
    categoryId?: string;
    accountId?: string;
    vendorId?: string;
    paymentMethod?: string;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ rows: any[]; total: number }> {
    await this.ensureDefaultCategories(tenantId);

    const conditions: string[] = ['e.tenant_id = $1'];
    const params: any[] = [tenantId];
    let idx = 2;
    if (filters.fromDate) {
      conditions.push(`e.expense_date >= $${idx}`);
      params.push(filters.fromDate);
      idx++;
    }
    if (filters.toDate) {
      conditions.push(`e.expense_date <= $${idx}`);
      params.push(filters.toDate);
      idx++;
    }
    if (filters.categoryId) {
      conditions.push(`e.category_id = $${idx}`);
      params.push(filters.categoryId);
      idx++;
    }
    if (filters.accountId) {
      conditions.push(`e.account_id = $${idx}`);
      params.push(filters.accountId);
      idx++;
    }
    if (filters.vendorId) {
      conditions.push(`e.vendor_id = $${idx}`);
      params.push(filters.vendorId);
      idx++;
    }
    if (filters.paymentMethod) {
      conditions.push(`e.payment_method = $${idx}`);
      params.push(filters.paymentMethod);
      idx++;
    }
    if (filters.search && filters.search.trim()) {
      conditions.push(`(e.description LIKE $${idx} OR e.payee_name LIKE $${idx} OR e.reference_number LIKE $${idx})`);
      params.push(`%${filters.search.trim()}%`);
      idx++;
    }
    const whereClause = conditions.join(' AND ');
    const limit = Math.min(filters.limit ?? 500, 10000);
    const offset = filters.offset ?? 0;

    const countRes = await this.db.query(
      `SELECT COUNT(*) as total FROM expenses e WHERE ${whereClause}`,
      params
    );
    const total = parseInt(String(countRes[0]?.total ?? '0'), 10);

    const rows = await this.db.query(
      `SELECT e.id, e.tenant_id, e.branch_id, e.category_id, e.account_id, e.vendor_id, e.payee_name, e.amount,
              e.payment_account_id, e.expense_date, e.description, e.attachment_url, e.cash_source, e.status,
              e.payment_method, e.recurring_id, e.reference_number, e.tax_amount, e.journal_entry_id,
              e.created_by, e.created_at, e.correction_status, e.reverses_id,
              ec.name as category_name,
              b.name as branch_name,
              v.name as vendor_name,
              sba.name as payment_account_name,
              ea.name as expense_account_name,
              ea.code as expense_account_code
       FROM expenses e
       LEFT JOIN expense_categories ec ON e.category_id = ec.id AND ec.tenant_id = e.tenant_id
       LEFT JOIN accounts ea ON e.account_id = ea.id AND ea.tenant_id = e.tenant_id
       LEFT JOIN shop_branches b ON e.branch_id = b.id AND b.tenant_id = e.tenant_id
       LEFT JOIN shop_vendors v ON e.vendor_id = v.id AND v.tenant_id = e.tenant_id
       LEFT JOIN shop_bank_accounts sba ON e.payment_account_id = sba.id AND sba.tenant_id = e.tenant_id
       WHERE ${whereClause}
       ORDER BY e.expense_date DESC, e.created_at DESC, e.id DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    );

    return {
      rows: rows.map((r: any) => ({
        id: r.id,
        tenantId: r.tenant_id,
        branchId: r.branch_id,
        categoryId: r.category_id,
        accountId: r.account_id,
        expenseAccountName: r.expense_account_name,
        expenseAccountCode: r.expense_account_code,
        categoryName: r.category_name,
        vendorId: r.vendor_id,
        vendorName: r.vendor_name,
        payeeName: r.payee_name,
        amount: parseFloat(r.amount) || 0,
        paymentAccountId: r.payment_account_id,
        paymentAccountName: r.payment_account_name,
        expenseDate: r.expense_date,
        description: r.description,
        attachmentUrl: r.attachment_url, cashSource: r.cash_source,
        status: r.status,
        paymentMethod: r.payment_method,
        recurringId: r.recurring_id,
        referenceNumber: r.reference_number,
        taxAmount: parseFloat(r.tax_amount) || 0,
        journalEntryId: r.journal_entry_id,
        createdBy: r.created_by,
        createdAt: r.created_at,
        branchName: r.branch_name,
        // WP-17: 'reversed' | 'corrected' | 'reversal' | 'correction' (null for ordinary rows)
        correctionStatus: r.correction_status ?? null,
        reversesId: r.reverses_id ?? null,
      })),
      total,
    };
  }

  /** Get single expense by id */
  async getExpenseById(tenantId: string, expenseId: string): Promise<any | null> {
    const all = await this.db.query(
      `SELECT e.*, ec.name as category_name, b.name as branch_name, v.name as vendor_name,
              sba.name as payment_account_name, ea.name as expense_account_name, ea.code as expense_account_code
       FROM expenses e
       LEFT JOIN expense_categories ec ON e.category_id = ec.id
       LEFT JOIN accounts ea ON e.account_id = ea.id AND ea.tenant_id = e.tenant_id
       LEFT JOIN shop_branches b ON e.branch_id = b.id
       LEFT JOIN shop_vendors v ON e.vendor_id = v.id
       LEFT JOIN shop_bank_accounts sba ON e.payment_account_id = sba.id
       WHERE e.id = $1 AND e.tenant_id = $2`,
      [expenseId, tenantId]
    );
    if (all.length === 0) return null;
    const r = all[0];
    return {
      id: r.id,
      tenantId: r.tenant_id,
      branchId: r.branch_id,
      categoryId: r.category_id,
      accountId: r.account_id,
      expenseAccountName: r.expense_account_name,
      expenseAccountCode: r.expense_account_code,
      categoryName: r.category_name,
      vendorId: r.vendor_id,
      vendorName: r.vendor_name,
      payeeName: r.payee_name,
      amount: parseFloat(r.amount) || 0,
      paymentAccountId: r.payment_account_id,
      paymentAccountName: r.payment_account_name,
      expenseDate: r.expense_date,
      description: r.description,
      attachmentUrl: r.attachment_url, cashSource: r.cash_source,
      status: r.status,
      paymentMethod: r.payment_method,
      recurringId: r.recurring_id,
      referenceNumber: r.reference_number,
      taxAmount: parseFloat(r.tax_amount) || 0,
      journalEntryId: r.journal_entry_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      branchName: r.branch_name,
    };
  }

  /**
   * Posted expenses are corrected (reverse or edit), never deleted (WP-17 owner decision 1). The old delete
   * posted a reversal and then also deleted the original journal, leaving a stray credit.
   */
  async deleteExpense(tenantId: string, expenseId: string): Promise<void> {
    const expense = await this.getExpenseById(tenantId, expenseId);
    if (!expense) {
      const err: any = new Error('Expense not found.');
      err.statusCode = 404;
      throw err;
    }
    const ref = expense.referenceNumber || 'This expense';
    throw new UseCorrectionsError(
      'expense',
      expenseId,
      `${ref} is posted, so it can no longer be deleted. Open Expenses, find it and choose Correct… to reverse it or record a corrected expense. The original stays on record.`
    );
  }

  /** Get expense categories for tenant */
  async getCategories(tenantId: string, includeInactive = false): Promise<any[]> {
    await this.ensureDefaultCategories(tenantId);
    const activeClause = includeInactive
      ? ''
      : this.db.getType() === 'sqlite'
        ? ' AND ec.is_active = 1'
        : ' AND ec.is_active IS TRUE';
    const rows = await this.db.query(
      `SELECT ec.id, ec.tenant_id, ec.name, ec.account_id, ec.is_system, ec.entry_hidden, ec.sort_order, ec.is_active, a.code as account_code,
              ${expenseHead} AS usable
       FROM expense_categories ec
       JOIN accounts a ON ec.account_id = a.id AND a.tenant_id = ec.tenant_id
       WHERE ec.tenant_id = $1${activeClause}
       ORDER BY ec.sort_order ASC, ec.name ASC`,
      [tenantId]
    );
    return rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      accountId: r.account_id,
      accountCode: r.account_code,
      isSystem: r.is_system!==false, hidden:!!r.entry_hidden,
      // UAT25: false while the linked account is not approved for expense entry (for example Miscellaneous -> 81005).
      usable: r.usable === true,
      sortOrder: r.sort_order,
      isActive: r.is_active === undefined || r.is_active === null ? true : !!r.is_active || r.is_active === 1,
    }));
  }

  /** Create custom expense category (admin) */
  async createCategory(tenantId: string, data: { name: string; accountId: string }): Promise<any> {
    if (!data.name?.trim() || !data.accountId) {
      const err: any = new Error('Name and Chart of Accounts account are required.');
      err.statusCode = 400;
      throw err;
    }
    const existing = await this.db.query(
      `SELECT id FROM expense_categories WHERE tenant_id = $1 AND LOWER(regexp_replace(trim(name), '[[:space:]]+', ' ', 'g')) = LOWER(regexp_replace(trim($2), '[[:space:]]+', ' ', 'g'))`,
      [tenantId, data.name.trim()]
    );
    if (existing.length > 0) {
      const err: any = new Error('A category with this name already exists. Restore it if archived.');
      err.statusCode = 409;
      throw err;
    }
    await eligible(this.db,tenantId,data.accountId);
    const res = await this.db.query(
      `INSERT INTO expense_categories (tenant_id, name, account_id, is_system, sort_order, is_active)
       VALUES ($1, $2, $3, FALSE, 999, TRUE)
       RETURNING id, name, account_id, is_system, sort_order, is_active`,
      [tenantId, data.name.trim(), data.accountId]
    );
    const row = res[0];
    return {
      id: row.id,
      name: row.name,
      accountId: row.account_id,
      isSystem: !!row.is_system,
      sortOrder: row.sort_order,
      isActive: row.is_active === undefined || row.is_active === null ? true : !!row.is_active || row.is_active === 1,
    };
  }

  /** Update category name and/or linked default expense account */
  async updateCategory(
    tenantId: string,
    categoryId: string,
    data: { name?: string; accountId?: string; isActive?: boolean }
  ): Promise<any> {
    const existing = await this.db.query(
      `SELECT id, name, is_system, account_id FROM expense_categories WHERE id = $1 AND tenant_id = $2`,
      [categoryId, tenantId]
    );
    if (existing.length === 0) {
      const err: any = new Error('Category not found.');
      err.statusCode = 404;
      throw err;
    }
    const rowBefore=existing[0];
    if(rowBefore.is_system!==false && (data.name!==undefined||data.accountId!==undefined||data.isActive!==undefined))
      refuse('System or unverified category. Use visibility settings only.');
    if(data.accountId!=null)await eligible(this.db,tenantId,data.accountId);
    if(data.isActive===false||data.accountId&&data.accountId!==rowBefore.account_id||(data as any).hidden===true){
      const used=await this.db.query('SELECT id FROM recurring_expenses WHERE tenant_id=$1 AND category_id=$2 LIMIT 1',[tenantId,categoryId]);
      if(used.length)refuse('Resolve linked schedules before changing this category.');
    }
    if (data.name != null && data.name.trim()) {
      const dup = await this.db.query(
        `SELECT id FROM expense_categories WHERE tenant_id = $1 AND LOWER(regexp_replace(trim(name), '[[:space:]]+', ' ', 'g')) = LOWER(regexp_replace(trim($2), '[[:space:]]+', ' ', 'g')) AND id <> $3`,
        [tenantId, data.name.trim(), categoryId]
      );
      if (dup.length > 0) {
        const err: any = new Error('A category with this name already exists. Restore it if archived.');
        err.statusCode = 409;
        throw err;
      }
    }
    if (data.accountId != null) {
      const acc = await this.db.query(
        `SELECT id FROM accounts WHERE id = $1 AND tenant_id = $2 AND type = 'Expense'`,
        [data.accountId, tenantId]
      );
      if (acc.length === 0) {
        const err: any = new Error('Invalid expense account.');
        err.statusCode = 400;
        throw err;
      }
    }

    let n = 1;
    const params: any[] = [];
    const parts: string[] = [];
    if(typeof (data as any).hidden==='boolean'){ parts.push('entry_hidden=$'+n++);params.push((data as any).hidden) }
    if (data.name != null && data.name.trim()) {
      parts.push(`name = $${n++}`);
      params.push(data.name.trim());
    }
    if (data.accountId != null) {
      parts.push(`account_id = $${n++}`);
      params.push(data.accountId);
    }
    if (data.isActive !== undefined) {
      parts.push(`is_active = $${n++}`);
      params.push(data.isActive);
    }
    const tsExpr = this.db.getType() === 'sqlite' ? "datetime('now')" : 'NOW()';
    parts.push(`updated_at = ${tsExpr}`);
    if (parts.length === 1) {
      const err: any = new Error('No changes provided.');
      err.statusCode = 400;
      throw err;
    }
    params.push(categoryId, tenantId);
    await this.db.execute(
      `UPDATE expense_categories SET ${parts.join(', ')} WHERE id = $${n} AND tenant_id = $${n + 1}`,
      params
    );

    const rows = await this.db.query(
      `SELECT ec.id, ec.name, ec.account_id, ec.is_system, ec.sort_order, ec.is_active, a.code as account_code
       FROM expense_categories ec
       JOIN accounts a ON ec.account_id = a.id AND a.tenant_id = ec.tenant_id
       WHERE ec.id = $1 AND ec.tenant_id = $2`,
      [categoryId, tenantId]
    );
    const r = rows[0];
    return {
      id: r.id,
      name: r.name,
      accountId: r.account_id,
      accountCode: r.account_code,
      isSystem: !!r.is_system,
      sortOrder: r.sort_order,
      isActive: r.is_active === undefined || r.is_active === null ? true : !!r.is_active || r.is_active === 1,
    };
  }

  /** Recurring: list */
  async listRecurring(tenantId: string): Promise<any[]> {
    const rows = await this.db.query(
      `SELECT r.*,r.next_run_date::text due,r.end_day::text until, ec.name as category_name
       FROM recurring_expenses r
       JOIN expense_categories ec ON r.category_id = ec.id AND ec.tenant_id = r.tenant_id
       WHERE r.tenant_id = $1
       ORDER BY r.next_run_date ASC`,
      [tenantId]
    );
    return rows.map((r: any) => ({
      id: r.id,
      categoryId: r.category_id,
      categoryName: r.category_name,
      amount: Number(r.occurrence_override?.amount??r.amount),
      frequency: r.frequency,
      nextRunDate:r.due, endDay:r.until, ended:!!r.until&&r.until<r.due,
      autoGenerate: !!r.auto_generate,
      lastGeneratedAt: r.last_generated_at,
      payeeName: r.payee_name,
      paymentAccountId: r.payment_account_id,
      paymentMethod: r.payment_method,
      description: r.description,
      createdAt: r.created_at,
    }));
  }

  /** Recurring: create */
  async createRecurring(tenantId: string, data: {
    categoryId: string;
    amount: number;
    frequency: 'weekly' | 'monthly' | 'yearly';
    nextRunDate: string;
    autoGenerate?: boolean;
    payeeName?: string;
    paymentAccountId?: string;
    paymentMethod?: string;
    description?: string;
  }): Promise<any> {
    if (!data.categoryId || data.amount <= 0 || !data.nextRunDate || !data.frequency) {
      const err: any = new Error('Category, amount, frequency, and next run date are required.');
      err.statusCode = 400;
      throw err;
    }
    dateOnly(data.nextRunDate);
    following(data.nextRunDate,data.frequency,data.nextRunDate);
    if(!Number.isFinite(Number(data.amount)))refuse('Enter a valid amount.');
    const [cat]=await this.db.query("SELECT account_id FROM expense_categories WHERE tenant_id=$1 AND id=$2 AND is_active AND NOT entry_hidden",[tenantId,data.categoryId]);
    if(!cat)refuse('Verify the category mapping.');
    await eligible(this.db,tenantId,cat.account_id);
    if(data.autoGenerate===true&&!data.paymentAccountId && data.paymentMethod!=='OTHER')refuse('Automatic posting requires a funding source.');
    const res = await this.db.query(
      `INSERT INTO recurring_expenses (tenant_id, category_id, amount, frequency, next_run_date, auto_generate, payee_name, payment_account_id, payment_method, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        tenantId,
        data.categoryId,
        data.amount,
        data.frequency,
        data.nextRunDate,
        data.autoGenerate === true,
        data.payeeName || null,
        data.paymentAccountId || null,
        data.paymentMethod || 'Bank',
        data.description || null,
      ]
    );
    return { id: res[0].id };
  }

  /** Process due recurring expenses (create expense records and advance next_run_date) */
  /**
   * Posts the due recurring expenses marked "post automatically". WP-21-D7: one paid in cash goes through the drawer
   * rules like any cash expense — into the open day (Simple) or the caller's open shift; with no drawer open it is not
   * posted by itself and stays due (listed in `waiting`), for someone to post it with "Post now".
   */
  async processDueRecurring(tenantId: string, upToDate: string, createdBy?: string, role?: string | null): Promise<{ created: number; waiting: { id: string; reason: string }[] }> {
    if (dateOnly(upToDate)>await tenantTodayYmd(tenantId))refuse('Future posting is unavailable.');
    const rows = await this.db.query(
      `SELECT r.*, r.next_run_date::text due, r.calendar_anchor::text anchor, ec.account_id AS category_account_id
       FROM recurring_expenses r
       JOIN expense_categories ec ON r.category_id = ec.id AND ec.tenant_id = r.tenant_id
       WHERE r.tenant_id = $1 AND r.next_run_date <= $2 AND (r.end_day IS NULL OR r.next_run_date<=r.end_day) AND r.auto_generate = TRUE -- was '= 1', which PostgreSQL refused (boolean = integer)
       ORDER BY r.next_run_date ASC`,
      [tenantId, upToDate]
    );
    let created = 0;
    const waiting: { id: string; reason: string }[] = [];
    for (const r of rows) {
      try {
        const pm = (r.payment_method || 'BANK') as ExpensePaymentMethod;
        const nextRun=following(r.due,r.frequency,r.anchor||r.due);
        await this.ensureDefaultCategories(tenantId);
        // Claim this due date and post in a single transaction. Concurrent callers
        // recheck the previous date after the first caller commits or rolls back.
        const posted=await this.db.transaction(async (client:any)=>{
          const claim=await client.query(
            `UPDATE recurring_expenses SET next_run_date=$1,calendar_anchor=COALESCE(calendar_anchor,next_run_date),occurrence_override=NULL,last_generated_at=$2,updated_at=$2
               WHERE id=$3 AND tenant_id=$4 AND next_run_date=$5 AND auto_generate=TRUE AND occurrence_history=$6::jsonb AND (end_day IS NULL OR next_run_date<=end_day)
               RETURNING id`,
            [nextRun,new Date().toISOString().slice(0,19).replace('T',' '),r.id,tenantId,r.due,JSON.stringify(r.occurrence_history)]
          );
          if(!claim.length)return false;
          await this.createExpenseInTransaction(client,tenantId, {
            expenseDate: r.due,
            categoryId: r.category_id,
            accountId: r.category_account_id,
            amount: Number(r.occurrence_override?.amount??r.amount),
            paymentMethod: pm === 'CASH' || pm === 'BANK' || pm === 'OTHER' ? pm : 'BANK',
            payeeName: r.payee_name,
            paymentAccountId: pm === 'OTHER' ? undefined : r.payment_account_id,
            description: r.description || `Recurring: ${r.frequency}`,
            createdBy,
            counterCash: { role: role ?? null, request: null },
          }, { claimedScheduleId: claim[0].id });
          return true;
        });
        if(posted){
          created++;
          const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
          notifyDailyReportUpdated(tenantId).catch(() => {});
        }
      } catch (e: any) {
        if (e instanceof CashDrawerRefused || e.statusCode) waiting.push({ id: r.id, reason: e.message });
        else console.error('Recurring expense generation failed for', r.id, e);
      }
    }
    return { created, waiting };
  }

  /** Monthly expense summary */
  async getMonthlySummary(tenantId: string, year: number, month: number): Promise<any> {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const end = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const prevStart = `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
    const prevEnd = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${new Date(prevYear, prevMonth, 0).getDate()}`;

    const current = await this.db.query(
      `SELECT COALESCE(SUM(amount), 0) as total, category_id, ec.name as category_name
       FROM expenses e
       LEFT JOIN expense_categories ec ON e.category_id = ec.id AND ec.tenant_id = e.tenant_id
       WHERE e.tenant_id = $1 AND e.expense_date >= $2 AND e.expense_date <= $3
       GROUP BY e.category_id, ec.name`,
      [tenantId, start, end]
    );
    const prev = await this.db.query(
      `SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE tenant_id = $1 AND expense_date >= $2 AND expense_date <= $3`,
      [tenantId, prevStart, prevEnd]
    );
    const prevTotal = parseFloat(prev[0]?.total ?? 0) || 0;
    const currTotal = current.reduce((s: number, r: any) => s + (parseFloat(r.total) || 0), 0);
    const growth = prevTotal > 0 ? ((currTotal - prevTotal) / prevTotal) * 100 : 0;

    return {
      totalExpenses: currTotal,
      previousMonthTotal: prevTotal,
      growthPercent: growth,
      byCategory: current.map((r: any) => ({
        categoryId: r.category_id,
        categoryName: r.category_name,
        total: parseFloat(r.total) || 0,
      })),
    };
  }

  /** Category-wise expense report (for charts) */
  async getCategoryWiseReport(tenantId: string, fromDate: string, toDate: string, accountId?: string): Promise<any[]> {
    const params: any[] = [tenantId, fromDate, toDate];
    let extra = '';
    if (accountId) {
      extra = ' AND e.account_id = $4';
      params.push(accountId);
    }
    const rows = await this.db.query(
      `SELECT ec.name as category_name, e.category_id, COALESCE(SUM(e.amount), 0) as total
       FROM expenses e
       LEFT JOIN expense_categories ec ON e.category_id = ec.id AND ec.tenant_id = e.tenant_id
       WHERE e.tenant_id = $1 AND e.expense_date >= $2 AND e.expense_date <= $3${extra}
       GROUP BY e.category_id, ec.name
       ORDER BY total DESC`,
      params
    );
    return rows.map((r: any) => ({
      categoryName: r.category_name || 'Uncategorized',
      categoryId: r.category_id,
      total: parseFloat(r.total) || 0,
    }));
  }

  /** Total expenses in range (optional category / CoA filters) */
  async getExpenseSummary(
    tenantId: string,
    fromDate: string,
    toDate: string,
    filters?: { categoryId?: string; accountId?: string }
  ): Promise<{ total: number }> {
    const conditions = ['tenant_id = $1', 'expense_date >= $2', 'expense_date <= $3'];
    const params: any[] = [tenantId, fromDate, toDate];
    let idx = 4;
    if (filters?.categoryId) {
      conditions.push(`category_id = $${idx}`);
      params.push(filters.categoryId);
      idx++;
    }
    if (filters?.accountId) {
      conditions.push(`account_id = $${idx}`);
      params.push(filters.accountId);
      idx++;
    }
    const row = await this.db.query(
      `SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE ${conditions.join(' AND ')}`,
      params
    );
    return { total: parseFloat(String(row[0]?.total ?? 0)) || 0 };
  }

  /** Monthly totals for trend chart */
  async getMonthlyExpenseTrend(
    tenantId: string,
    fromDate: string,
    toDate: string,
    filters?: { categoryId?: string; accountId?: string }
  ): Promise<{ month: string; total: number }[]> {
    const fmt =
      this.db.getType() === 'sqlite'
        ? `substr(e.expense_date, 1, 7)`
        : `to_char(e.expense_date, 'YYYY-MM')`;
    const conditions = ['e.tenant_id = $1', 'e.expense_date >= $2', 'e.expense_date <= $3'];
    const params: any[] = [tenantId, fromDate, toDate];
    let idx = 4;
    if (filters?.categoryId) {
      conditions.push(`e.category_id = $${idx}`);
      params.push(filters.categoryId);
      idx++;
    }
    if (filters?.accountId) {
      conditions.push(`e.account_id = $${idx}`);
      params.push(filters.accountId);
      idx++;
    }
    const where = conditions.join(' AND ');
    const rows = await this.db.query(
      `SELECT ${fmt} AS month, COALESCE(SUM(e.amount), 0) AS total
       FROM expenses e
       WHERE ${where}
       GROUP BY ${fmt}
       ORDER BY month ASC`,
      params
    );
    return rows.map((r: any) => ({
      month: String(r.month),
      total: parseFloat(String(r.total ?? 0)) || 0,
    }));
  }

  /** Expense vs Revenue (for P&L integration) */
  async getExpenseVsRevenue(tenantId: string, fromDate: string, toDate: string): Promise<any> {
    const expenseRows = await this.db.query(
      `SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE tenant_id = $1 AND expense_date >= $2 AND expense_date <= $3`,
      [tenantId, fromDate, toDate]
    );
    const salesRevenue = await this.db.query(
      `SELECT COALESCE(SUM(grand_total), 0) as total FROM shop_sales WHERE tenant_id = $1 AND status = 'Completed' AND DATE(created_at) >= $2 AND DATE(created_at) <= $3`,
      [tenantId, fromDate, toDate]
    );
    const mobileRevenue = await this.db.query(
      `SELECT COALESCE(SUM(grand_total), 0) as total FROM mobile_orders WHERE tenant_id = $1 AND status IN ('Confirmed','Packed','OutForDelivery','Delivered') AND DATE(created_at) >= $2 AND DATE(created_at) <= $3`,
      [tenantId, fromDate, toDate]
    );
    const totalExpenses = parseFloat(expenseRows[0]?.total ?? 0) || 0;
    const totalRevenue = (parseFloat(salesRevenue[0]?.total ?? 0) || 0) + (parseFloat(mobileRevenue[0]?.total ?? 0) || 0);
    const netProfit = totalRevenue - totalExpenses;
    const expensePercent = totalRevenue > 0 ? (totalExpenses / totalRevenue) * 100 : 0;

    return {
      totalSales: totalRevenue,
      totalExpenses,
      netProfit,
      expensePercentOfRevenue: expensePercent,
    };
  }

  /** Vendor expense report */
  async getVendorExpenseReport(tenantId: string, fromDate?: string, toDate?: string): Promise<any[]> {
    const joinConditions = ['e.vendor_id = v.id', 'e.tenant_id = v.tenant_id'];
    const params: any[] = [tenantId];
    let idx = 2;
    if (fromDate) {
      joinConditions.push(`e.expense_date >= $${idx}`);
      params.push(fromDate);
      idx++;
    }
    if (toDate) {
      joinConditions.push(`e.expense_date <= $${idx}`);
      params.push(toDate);
      idx++;
    }
    const joinClause = `LEFT JOIN expenses e ON ${joinConditions.join(' AND ')}`;
    const rows = await this.db.query(
      `SELECT v.id as vendor_id, v.name as vendor_name,
              COALESCE(SUM(e.amount), 0) as total_paid,
              COUNT(e.id) as expense_count
       FROM shop_vendors v
       ${joinClause}
       WHERE v.tenant_id = $1
       GROUP BY v.id, v.name
       ORDER BY total_paid DESC`,
      params
    );
    return rows.map((r: any) => ({
      vendorId: r.vendor_id,
      vendorName: r.vendor_name,
      totalPaid: parseFloat(r.total_paid) || 0,
      expenseCount: parseInt(r.expense_count, 10) || 0,
    }));
  }
}

let expenseServiceInstance: ExpenseService | null = null;
export function getExpenseService(): ExpenseService {
  if (!expenseServiceInstance) {
    expenseServiceInstance = new ExpenseService();
  }
  return expenseServiceInstance;
}
