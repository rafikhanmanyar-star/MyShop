-- UAT F05: the stored balance of a shop cash/bank account (shop_bank_accounts.balance) follows its ledger account
-- for sales, supplier and khata payments and refunds, but paid expenses (and their corrections) and shift cash
-- variances never moved it, so it drifted from the ledger (the owner's UAT shop: 0 against Cash on Hand −5,445).
-- From this release those postings move it (expenseService, expense correction adapter, postCashVariance,
-- reverseCashVariance). This one-off catch-up applies exactly the moves that were missed, from the records whose
-- journals still exist; nothing else in the stored balance is touched.

-- 1. Paid expenses and their reversal/correction mirrors (a mirror is negative, so it gives the amount back).
UPDATE shop_bank_accounts sba
SET balance = COALESCE(sba.balance, 0) - x.total, updated_at = NOW()
FROM (
  SELECT e.tenant_id, e.payment_account_id, SUM(e.amount) AS total
  FROM expenses e
  JOIN journal_entries j ON j.id = e.journal_entry_id AND j.tenant_id = e.tenant_id
  WHERE e.payment_account_id IS NOT NULL AND COALESCE(e.payment_method, '') <> 'OTHER'
  GROUP BY e.tenant_id, e.payment_account_id
) x
WHERE sba.tenant_id = x.tenant_id AND sba.id = x.payment_account_id AND ABS(x.total) >= 0.005;

-- 2. Shift cash variances: what the ShiftClose journals did to Cash on Hand, onto the shop account linked to it
--    (the active one first, then by name, as moveLinkedBankBalance picks it).
UPDATE shop_bank_accounts sba
SET balance = COALESCE(sba.balance, 0) + v.net, updated_at = NOW()
FROM (
  SELECT le.tenant_id, le.account_id, SUM(le.debit - le.credit) AS net
  FROM ledger_entries le
  JOIN journal_entries j ON j.id = le.journal_entry_id AND j.tenant_id = le.tenant_id AND j.source_module = 'ShiftClose'
  JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id AND a.code = '11101'
  GROUP BY le.tenant_id, le.account_id
) v
WHERE sba.tenant_id = v.tenant_id AND ABS(v.net) >= 0.005
  AND sba.id = (
    SELECT s2.id FROM shop_bank_accounts s2
    WHERE s2.tenant_id = v.tenant_id AND s2.chart_account_id = v.account_id
    ORDER BY s2.is_active DESC, s2.name LIMIT 1
  );
