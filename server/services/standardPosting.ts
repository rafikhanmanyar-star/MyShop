import { COA } from '../constants/accountCodes.js';
import { DEFAULT_COA_TEMPLATE } from './coaSeedService.js';

/**
 * UAT25 D-01 / D-02 (owner decisions MD-01, MD-03, MD-04). Standard posting defaults for a shop's own chart:
 *
 * 1. Only the allowlisted, unchanged standard operating expense accounts are approved for expense entry. The
 *    account must still carry the template's code, name, type, level and parent, be active, have no children,
 *    not fund payments and never have been reviewed (posting_role and posting_review both empty). Anything else
 *    (custom or edited accounts, cost of sales, shrinkage, purchase discounts, freight, finance charges) stays
 *    with the accountant's existing review.
 * 2. The shop gets one standard cash payment account linked to 11101 Cash on Hand, with zero balance and no
 *    journal, unless it already has a cash payment account (active or deliberately deactivated).
 *
 * ACCOUNTANT GATE: the allowlist below is a proposal awaiting the accountant's written confirmation. Until it is
 * recorded in corrections/uat25/accountant-review.md this build is conditional and must not be released.
 */
export const STANDARD_ALLOWLIST_VERSION = 'standard-allowlist:v1';

export const STANDARD_OPERATING_EXPENSE_CODES: readonly string[] = [
  COA.SALARIES_EXPENSE, COA.RENT_EXPENSE, COA.ELECTRICITY_EXPENSE, COA.GAS_EXPENSE, COA.INTERNET_EXPENSE,
  COA.OFFICE_SUPPLIES, COA.SOFTWARE_SUBSCRIPTION,
  COA.ADVERTISING_EXPENSE, COA.DELIVERY_EXPENSE, COA.COMMISSION_EXPENSE,
  COA.EQUIPMENT_MAINTENANCE, COA.SHOP_MAINTENANCE,
];

/** Never approved automatically, whatever their type says. */
export const EXCLUDED_FROM_AUTOMATIC_APPROVAL: readonly string[] = [
  COA.COST_OF_GOODS_SOLD, COA.INVENTORY_SHRINKAGE, COA.PURCHASE_DISCOUNTS, COA.FREIGHT_INWARD,
  COA.BANK_CHARGES, COA.INTEREST_EXPENSE, COA.PENALTIES_FINES, COA.LOSS_ON_ASSET_DISPOSAL, COA.OTHER_EXPENSES,
];

export const DEFAULT_CASH_ACCOUNT = { name: 'Main Cash Account', code: 'CASH-01' } as const;

/** Template rows for the allowlist: code, exact name and parent code. */
export function allowlistRows() {
  return STANDARD_OPERATING_EXPENSE_CODES.map(code => {
    const row = DEFAULT_COA_TEMPLATE.find(r => r.code === code);
    if (!row || row.type !== 'Expense' || row.level !== 4 || !row.parent_code) throw Error(`Allowlist code ${code} is not a standard expense leaf`);
    if (EXCLUDED_FROM_AUTOMATIC_APPROVAL.includes(code)) throw Error(`Allowlist code ${code} is excluded`);
    return { code: row.code, name: row.name, parent: row.parent_code };
  });
}

/**
 * Approve the unchanged allowlisted accounts of one tenant. Idempotent: rows already reviewed (by the accountant,
 * by an earlier run or deliberately disabled with a review note) are never touched.
 */
export async function approveStandardExpenseAccounts(client: any, tenantId: string, provenance = STANDARD_ALLOWLIST_VERSION) {
  const rows = allowlistRows();
  const approved = await client.query(
    `WITH allow(code,name,parent) AS (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))
     UPDATE accounts a SET posting_role='operating_expense', posting_review=$5, updated_at=NOW()
       FROM allow, accounts p
      WHERE a.tenant_id=$1 AND a.code=allow.code AND a.name=allow.name
        AND p.tenant_id=a.tenant_id AND p.id=a.parent_account_id AND p.code=allow.parent
        AND a.type='Expense' AND a.level=4 AND a.is_active AND NOT a.control_protected
        AND a.posting_role IS NULL AND (a.posting_review IS NULL OR length(trim(a.posting_review))=0)
        AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.tenant_id=a.tenant_id AND c.parent_account_id=a.id)
        AND NOT EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id=a.tenant_id AND b.chart_account_id=a.id)
     RETURNING a.id, a.code`,
    [tenantId, rows.map(r => r.code), rows.map(r => r.name), rows.map(r => r.parent), provenance]
  );
  return approved as { id: string; code: string }[];
}

/**
 * Create the standard cash payment account once. Returns the new id, or null when the shop already has a cash
 * payment account (active or deactivated: a deliberate deactivation is respected) or 11101 is already linked.
 */
export async function ensureDefaultCashAccount(client: any, tenantId: string): Promise<string | null> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop:default-cash:' || $1))`, [tenantId]);
  const existing = await client.query(
    `SELECT 1 FROM shop_bank_accounts WHERE tenant_id=$1 AND account_type='Cash' LIMIT 1`, [tenantId]);
  if (existing.length) return null;
  const chart = await client.query(
    `SELECT a.id FROM accounts a WHERE a.tenant_id=$1 AND a.code=$2 AND a.type='Asset' AND a.is_active
       AND (a.level IS NULL OR a.level=4) AND (a.posting_role IS NULL OR a.posting_role='cash')
       AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.tenant_id=a.tenant_id AND c.parent_account_id=a.id)
       AND NOT EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id=a.tenant_id AND b.chart_account_id=a.id)`,
    [tenantId, COA.CASH_ON_HAND]);
  if (chart.length !== 1) return null;
  const [settings] = await client.query(`SELECT currency FROM shop_settings WHERE tenant_id=$1`, [tenantId]);
  const res = await client.query(
    `INSERT INTO shop_bank_accounts (tenant_id, name, code, account_type, currency, chart_account_id, is_active, balance)
     VALUES ($1, $2, $3, 'Cash', $4, $5, TRUE, 0) RETURNING id`,
    [tenantId, DEFAULT_CASH_ACCOUNT.name, DEFAULT_CASH_ACCOUNT.code, settings?.currency || 'PKR', chart[0].id]);
  return res[0].id;
}

/** First-run provisioning, inside the caller's transaction, after the chart of accounts is seeded. */
export async function provisionStandardPostingDefaults(client: any, tenantId: string) {
  const approved = await approveStandardExpenseAccounts(client, tenantId);
  const cashAccountId = await ensureDefaultCashAccount(client, tenantId);
  return { approved: approved.length, cashAccountId };
}

/**
 * UAT25 MD-03 / owner request 24-Dec: the accountant (or owner) approves an additional expense account, or withdraws an
 * approval, from the chart of accounts. A note is required and the change is audited. Cost of sales accounts (under
 * 50000, including COGS, shrinkage, purchase discounts and freight), contra (credit-normal) accounts, control-protected
 * accounts, parents, inactive accounts and payment accounts can never be approved. A withdrawal keeps its note, so the
 * standard backfill never re-approves an account somebody deliberately disabled.
 */
export class ExpenseApprovalError extends Error {
  statusCode = 409;
  code = 'CHECK_MAPPING';
}

export async function setExpenseApproval(
  db: any,
  tenantId: string,
  accountId: string,
  input: { approve: boolean; note: string },
  actor: { id: string; name: string; role: string },
) {
  const note = String(input?.note ?? '').trim();
  if (note.length < 5) throw Object.assign(new ExpenseApprovalError('Add a note of at least 5 characters for the audit trail.'), { statusCode: 400 });
  if (!['admin', 'accountant'].includes(actor.role)) throw Object.assign(new ExpenseApprovalError('Only the owner or the accountant can change expense approvals.'), { statusCode: 403 });
  const { writeAudit } = await import('./corrections/audit.js');
  return db.transaction(async (tx: any) => {
    const rows = await tx.query(
      `SELECT a.id, a.code, a.name, a.type, a.level, a.is_active, a.control_protected, a.normal_balance,
              a.posting_role, a.posting_review,
              EXISTS (SELECT 1 FROM accounts c WHERE c.tenant_id=a.tenant_id AND c.parent_account_id=a.id) AS has_children,
              EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id=a.tenant_id AND b.chart_account_id=a.id) AS funds,
              (WITH RECURSIVE up(id, code, parent) AS (
                 SELECT p.id, p.code, p.parent_account_id FROM accounts p WHERE p.tenant_id=a.tenant_id AND p.id=a.parent_account_id
                 UNION ALL SELECT g.id, g.code, g.parent_account_id FROM accounts g JOIN up ON g.id=up.parent AND g.tenant_id=a.tenant_id)
               SELECT bool_or(code LIKE '5%') FROM up) AS under_cost_of_sales
         FROM accounts a WHERE a.tenant_id=$1 AND a.id=$2 FOR UPDATE OF a`,
      [tenantId, accountId]);
    if (rows.length !== 1) throw Object.assign(new ExpenseApprovalError('Account not found.'), { statusCode: 404 });
    const a = rows[0];
    const before = { posting_role: a.posting_role, posting_review: a.posting_review };
    if (input.approve) {
      const why =
        a.type !== 'Expense' ? 'Only expense accounts can be approved for expense entry.'
        : !a.is_active ? 'Activate the account first.'
        : a.level != null && a.level !== 4 ? 'Approve a detail (level 4) account, not a group.'
        : a.has_children ? 'This account has sub-accounts. Approve a detail account instead.'
        : a.funds ? 'A payment account cannot be an expense head.'
        : a.control_protected ? 'This is a protected control account.'
        : a.normal_balance === 'credit' ? 'A contra (credit) account cannot be an expense head.'
        : EXCLUDED_FROM_AUTOMATIC_APPROVAL.slice(0, 4).includes(a.code) || String(a.code ?? '').startsWith('5') || a.under_cost_of_sales
          ? 'Cost of sales accounts are posted by sales, stock and purchases, not entered as expenses.'
        : a.posting_role === 'operating_expense' ? 'Already approved.'
        : null;
      if (why) throw new ExpenseApprovalError(why);
    } else {
      if (a.posting_role !== 'operating_expense') throw new ExpenseApprovalError('This account is not approved for expense entry.');
      const linked = await tx.query(
        `SELECT 1 FROM recurring_expenses r JOIN expense_categories c ON c.id=r.category_id AND c.tenant_id=r.tenant_id
          WHERE r.tenant_id=$1 AND c.account_id=$2 AND (r.end_day IS NULL OR r.end_day>=r.next_run_date) LIMIT 1`, [tenantId, accountId]);
      if (linked.length) throw new ExpenseApprovalError('End or move the recurring expenses that use this account first.');
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const review = `${input.approve ? 'approved' : 'withdrawn'} by ${actor.name || actor.id} ${stamp}: ${note}`.slice(0, 500);
    await tx.query(`UPDATE accounts SET posting_role=$3, posting_review=$4, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`,
      [tenantId, accountId, input.approve ? 'operating_expense' : null, review]);
    const after = { posting_role: input.approve ? 'operating_expense' : null, posting_review: review };
    await writeAudit(tx, tenantId, {
      entity: 'accounts', entityId: accountId, action: input.approve ? 'expense_approval_granted' : 'expense_approval_withdrawn',
      actor, reason: note, before, after,
    });
    return { id: accountId, code: a.code, approved: input.approve, review };
  });
}
