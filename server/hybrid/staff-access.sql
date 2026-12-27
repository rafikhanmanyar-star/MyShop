-- Private Hybrid provisioning only, following the verified Cloud migration plan.
-- The platform provisions the original settings row. No runtime INSERT or tenant administration.
DO $$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
   WHERE c.oid='public.mobile_ordering_settings'::regclass AND c.relrowsecurity
     AND p.polname='tenant_isolation' AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL)
 OR EXISTS (SELECT FROM pg_roles WHERE rolname='myshop_api' AND (rolsuper OR rolbypassrls))
 OR has_table_privilege('myshop_api','public.mobile_ordering_settings','INSERT,UPDATE,DELETE,TRUNCATE')
 THEN RAISE EXCEPTION 'Inspect settings policy and privileges before provisioning'; END IF;
 GRANT UPDATE(is_enabled,minimum_order_amount,delivery_fee,free_delivery_above,estimated_delivery_minutes,updated_at)
 ON public.mobile_ordering_settings TO myshop_api;
END $$;
