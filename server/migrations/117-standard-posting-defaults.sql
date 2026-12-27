-- UAT25 D-01 / D-02 upgrade backfill (owner decisions MD-01, MD-03, MD-04). Idempotent, no journal postings.
-- 1. Approve only the allowlisted standard operating expense accounts that are still exactly as the template made
--    them (code, name, type, level 4, parent), active, childless, not a payment link and never reviewed.
--    Custom, renamed, moved, deactivated or already reviewed accounts are left for the accountant.
--    Keep this list identical to server/services/standardPosting.ts (checked by standardPosting.test.ts).
-- 2. A shop with no cash payment account gets the standard zero-balance cash account linked to 11101 (UAT26 N-2:
--    also a shop that has only a bank account). A shop with any cash account, active or deactivated, is not changed.
WITH allow(code, name, parent) AS (VALUES
  ('61001','Salaries Expense','61000'), ('61002','Rent Expense','61000'), ('61003','Electricity Expense','61000'),
  ('61004','Gas Expense','61000'), ('61005','Internet Expense','61000'), ('61006','Office Supplies','61000'),
  ('61007','Software Subscription','61000'),
  ('62001','Advertising Expense','62000'), ('62002','Delivery Expense','62000'), ('62003','Commission Expense','62000'),
  ('63001','Equipment Maintenance','63000'), ('63002','Shop Maintenance','63000'))
UPDATE accounts a SET posting_role = 'operating_expense', posting_review = 'standard-allowlist:v1 (upgrade 117)', updated_at = NOW()
  FROM allow, accounts p
 WHERE a.code = allow.code AND a.name = allow.name
   AND p.tenant_id = a.tenant_id AND p.id = a.parent_account_id AND p.code = allow.parent
   AND a.type = 'Expense' AND a.level = 4 AND a.is_active AND NOT a.control_protected
   AND a.posting_role IS NULL AND (a.posting_review IS NULL OR length(trim(a.posting_review)) = 0)
   AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.tenant_id = a.tenant_id AND c.parent_account_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id = a.tenant_id AND b.chart_account_id = a.id);

INSERT INTO shop_bank_accounts (tenant_id, name, code, account_type, currency, chart_account_id, is_active, balance)
SELECT a.tenant_id, 'Main Cash Account', 'CASH-01', 'Cash', COALESCE(s.currency, 'PKR'), a.id, TRUE, 0
  FROM accounts a
  LEFT JOIN shop_settings s ON s.tenant_id = a.tenant_id
 WHERE a.code = '11101' AND a.type = 'Asset' AND a.is_active AND (a.level IS NULL OR a.level = 4)
   AND (a.posting_role IS NULL OR a.posting_role = 'cash')
   AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.tenant_id = a.tenant_id AND c.parent_account_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id = a.tenant_id AND b.account_type = 'Cash')
   AND NOT EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id = a.tenant_id AND b.chart_account_id = a.id)
   AND (SELECT count(*) FROM accounts d WHERE d.tenant_id = a.tenant_id AND d.code = '11101') = 1;
