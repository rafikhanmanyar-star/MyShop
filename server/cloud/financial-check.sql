-- Reconcile to the tenant ledger in exact PostgreSQL decimals. No fuzzy rounding.
LOCK TABLE shop_bank_accounts,accounts,expenses,journal_entries,ledger_entries IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (
   SELECT FROM shop_bank_accounts b LEFT JOIN accounts a ON (a.tenant_id,a.id)=(b.tenant_id,b.chart_account_id)
   WHERE a.id IS NULL OR b.balance IS NULL
 ) OR EXISTS (
   SELECT FROM shop_bank_accounts GROUP BY tenant_id,chart_account_id HAVING count(*)>1
 ) OR EXISTS (
   SELECT FROM ledger_entries l
   LEFT JOIN journal_entries j ON (j.tenant_id,j.id)=(l.tenant_id,l.journal_entry_id)
   LEFT JOIN accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
   LEFT JOIN shop_bank_accounts b ON (b.tenant_id,b.chart_account_id)=(a.tenant_id,a.id)
   WHERE a.id IS NULL OR j.id IS NULL OR l.debit IS NULL OR l.credit IS NULL
     OR (j.source_module IN ('Manual','ShiftClose') AND
        (j.status IS DISTINCT FROM 'Posted' OR (a.code='11101' AND b.id IS NULL)))
 ) OR EXISTS (
   SELECT FROM ledger_entries GROUP BY tenant_id,journal_entry_id HAVING sum(debit)<>sum(credit)
 ) OR EXISTS (
   SELECT FROM expenses e LEFT JOIN shop_bank_accounts b ON (b.tenant_id,b.id)=(e.tenant_id,e.payment_account_id)
   LEFT JOIN journal_entries j ON (j.tenant_id,j.id)=(e.tenant_id,e.journal_entry_id)
   WHERE e.payment_account_id IS NOT NULL AND coalesce(e.payment_method,'')<>'OTHER'
     AND (b.id IS NULL OR j.id IS NULL OR j.status IS DISTINCT FROM 'Posted' OR e.status IS DISTINCT FROM 'paid' OR e.amount IS NULL)
 ) THEN
   RAISE EXCEPTION 'Manual reconciliation required: ambiguous account link, payment or journal';
 END IF;
END $$;
CREATE TEMP TABLE balance_proof ON COMMIT DROP AS
 SELECT b.tenant_id,b.id,b.chart_account_id,b.balance AS before_amount,
  coalesce((SELECT sum(l.debit-l.credit) FROM ledger_entries l
     JOIN journal_entries j ON (j.tenant_id,j.id)=(l.tenant_id,l.journal_entry_id)
     WHERE l.tenant_id=b.tenant_id AND l.account_id=b.chart_account_id AND j.status='Posted'),0) AS expected
 FROM shop_bank_accounts b;
