-- WP-22 / UAT F05 follow-up: manual journals (Accounting › Manual Journal: post, edit, delete) on a cash/bank chart
-- account moved the ledger but not the linked shop account's stored balance (shop_bank_accounts.balance). From this
-- release they move it (accountingService.moveStoredBalancesForLines). This catch-up applies what the existing manual
-- journals did to each linked account; nothing else is touched.
UPDATE shop_bank_accounts sba
SET balance = COALESCE(sba.balance, 0) + m.net, updated_at = NOW()
FROM (
  SELECT le.tenant_id, le.account_id, SUM(le.debit - le.credit) AS net
  FROM ledger_entries le
  JOIN journal_entries j ON j.id = le.journal_entry_id AND j.tenant_id = le.tenant_id AND j.source_module = 'Manual'
  GROUP BY le.tenant_id, le.account_id
) m
WHERE sba.tenant_id = m.tenant_id AND ABS(m.net) >= 0.005
  AND sba.id = (
    SELECT s2.id FROM shop_bank_accounts s2
    WHERE s2.tenant_id = m.tenant_id AND s2.chart_account_id = m.account_id
    ORDER BY s2.is_active DESC, s2.name LIMIT 1
  );
