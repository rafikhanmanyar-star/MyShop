-- Executed by the migration owner, inside the same transaction as the schema.
-- Local-only tables are kept for immutable schema parity, never granted to the API.
DO $$
DECLARE
  t text;
  r record;
  predicate text := 'tenant_id = NULLIF(public.get_current_tenant_id(), '''')';
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='myshop_api' AND NOT rolsuper
       AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)
     OR pg_has_role('myshop_api',current_user,'MEMBER')
     OR has_schema_privilege('myshop_api','public','CREATE') THEN
    RAISE EXCEPTION 'Missing or privileged runtime role';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'held_sales','shift_overage_settlements','idempotency_keys','terminal_pair_requests',
    'cash_opening_balances','cash_reconciliations','migration_packages',
    'migration_package_items','migration_package_attempts','restore_records',
    'shop_settings','settings_section_locks','document_counters','correction_requests',
    'audit_log','cogs_adjustments','sale_batch_allocations','cogs_adjustment_allocations',
    'day_cash_transfers','day_close_steps','day_count_corrections','pos_approvals'
  ] LOOP
    IF EXISTS (SELECT FROM pg_policies WHERE schemaname='public' AND tablename=t
               AND policyname <> 'tenant_isolation') THEN
      RAISE EXCEPTION 'Review unknown policies on %', t;
    END IF;
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,myshop_api',t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (%s) WITH CHECK (%s)',t,predicate,predicate);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT nonempty_shop CHECK (tenant_id <> '''')',t);
  END LOOP;

  -- An id-only FK checks existence, even across RLS boundaries. Bind both keys.
  FOR r IN SELECT * FROM (VALUES
    ('held_sales','user_id','users'),('held_sales','resolved_by','users'),
    ('held_sales','requested_terminal_id','shop_terminals'),('held_sales','requested_shift_id','cashier_shifts'),
    ('held_sales','posted_sale_id','shop_sales'),('shop_sales','held_sale_id','held_sales'),
    ('shift_overage_settlements','shift_id','cashier_shifts'),
    ('shift_overage_settlements','held_sale_id','held_sales'),
    ('shift_overage_settlements','journal_entry_id','journal_entries'),
    ('idempotency_keys','user_id','users'),('terminal_pair_requests','terminal_id','shop_terminals'),
    ('cash_opening_balances','recorded_by','users'),('cash_reconciliations','recorded_by','users'),
    ('cash_opening_balances','journal_entry_id','journal_entries'),('cash_reconciliations','journal_entry_id','journal_entries'),
    ('sale_batch_allocations','sale_item_id','shop_sale_items'),('sale_batch_allocations','batch_id','inventory_batches'),
    ('cogs_adjustment_allocations','adjustment_id','cogs_adjustments'),
    ('pos_approvals','approver_id','users'),('pos_approvals','requested_by','users'),
    ('settings_section_locks','user_id','users'),('categories','merged_into_id','categories'),
    ('day_cash_transfers','after_shift_id','cashier_shifts'),('day_count_corrections','shift_id','cashier_shifts'),
    ('day_close_steps','shift_id','cashier_shifts'),('shop_sales_returns','shift_id','cashier_shifts')
  ) AS links(child,col,parent) LOOP
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (tenant_id,id)',
                   'cloud_parent_'||r.parent,r.parent);
    EXECUTE format('ALTER TABLE public.%I ADD FOREIGN KEY (tenant_id,%I) REFERENCES public.%I(tenant_id,id)',
                   r.child,r.col,r.parent);
  END LOOP;
END $$;
ALTER TABLE public.idempotency_keys ADD FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);
-- Failed package attempts may precede a package, but must belong to a tenant.
ALTER TABLE public.migration_package_attempts ADD FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);
REVOKE ALL ON public.db_conventions,public.backup_settings FROM PUBLIC,myshop_api;
GRANT USAGE ON SCHEMA public TO myshop_api;
GRANT SELECT ON db_conventions,supplier_payments,purchase_bill_payments,
  day_cash_transfers,held_sales,shift_overage_settlements,cash_opening_balances,cash_reconciliations TO myshop_api;
GRANT SELECT,INSERT ON audit_log,cogs_adjustments,cogs_adjustment_allocations,sale_batch_allocations TO myshop_api;
GRANT SELECT,INSERT,UPDATE ON shop_settings,document_counters,correction_requests,idempotency_keys,pos_approvals TO myshop_api;
GRANT SELECT,INSERT,UPDATE,DELETE ON settings_section_locks TO myshop_api;
