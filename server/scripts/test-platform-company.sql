\set ON_ERROR_STOP on
-- Run with psql as postgres on the pre-090 cloud database.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE myshop_migrator;
\ir ../migrations/090-platform-company.sql
SET LOCAL ROLE myshop_api;
DO $test$
DECLARE
  actor record;
  sample jsonb := '{"company_name":"Trial shop 090","slug":"trial-shop-090","email":"trial090@example.invalid","timezone":"Asia/Karachi","adminName":"Trial Owner","username":"trial_owner"}';
  chart jsonb := '[{"code":"10000","name":"Assets","type":"Asset","level":1,"normal_balance":"debit"},
    {"code":"11000","name":"Current assets","type":"Asset","level":2,"normal_balance":"debit","parent_code":"10000"}]';
  dummy text := '$2b$12$' || repeat('a',53);
  shop text;
  other_shop text;
  part jsonb;
  reason text;
BEGIN
  IF current_user <> 'myshop_api' OR has_table_privilege('public.tenants','INSERT,UPDATE,DELETE')
     OR has_table_privilege('public.users','INSERT') OR has_table_privilege('public.platform_admins','INSERT')
     OR has_schema_privilege('public','CREATE') THEN
    RAISE EXCEPTION 'Unexpected runtime permissions';
  END IF;
  SELECT id,username INTO STRICT actor FROM public.platform_admins ORDER BY created_at LIMIT 1;
  BEGIN
    PERFORM public.platform_save_company(NULL,actor.username,NULL,sample,dummy,chart);
    RAISE EXCEPTION 'Missing actor accepted';
  EXCEPTION WHEN SQLSTATE 'P0901' THEN NULL;
  END;
  BEGIN
    PERFORM public.platform_save_company(actor.id,actor.username,NULL,sample,dummy,
      jsonb_set(chart,'{1,parent_code}','"missing"'));
    RAISE EXCEPTION 'Invalid chart accepted';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  IF EXISTS (SELECT FROM public.tenants WHERE slug = 'trial-shop-090') THEN
    RAISE EXCEPTION 'Partial setup detected';
  END IF;
  shop := public.platform_save_company(actor.id,actor.username,NULL,sample,dummy,chart)->>'id';
  FOR part IN SELECT * FROM jsonb_array_elements(
    '[{"company_name":"TRIAL SHOP 090"},{"email":"TRIAL090@example.invalid"},{"slug":"TRIAL-SHOP-090"}]'::jsonb)
  LOOP
    BEGIN
      PERFORM public.platform_save_company(actor.id,actor.username,NULL,
        sample || '{"company_name":"Trial second 090","slug":"trial-second-090","email":"second090@example.invalid"}'::jsonb || part,dummy,chart);
      RAISE EXCEPTION 'Duplicate accepted';
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS reason = CONSTRAINT_NAME;
      IF NOT (part ? reason) THEN RAISE EXCEPTION 'Wrong conflict: %',reason; END IF;
    END;
  END LOOP;
  other_shop := public.platform_save_company(actor.id,actor.username,NULL,
    sample || '{"company_name":"Trial second 090","slug":"trial-second-090","email":"second090@example.invalid"}'::jsonb,dummy,chart)->>'id';
  PERFORM public.platform_save_company(actor.id,actor.username,shop,'{"phone":"090"}',NULL,NULL);
  IF NOT EXISTS (SELECT FROM public.tenants WHERE id=shop AND phone='090' AND slug='trial-shop-090') THEN
    RAISE EXCEPTION 'Profile update failed';
  END IF;
  BEGIN
    PERFORM public.platform_save_company(actor.id,actor.username,shop,'{"slug":"changed-090"}',NULL,NULL);
    RAISE EXCEPTION 'Login link changed';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  PERFORM set_config('app.current_tenant_id',shop,true);
  IF (SELECT count(*) FROM public.accounts WHERE tenant_id=shop) <> 2
    OR NOT EXISTS (SELECT FROM public.accounts WHERE tenant_id=shop AND code='11000' AND parent_account_id IS NOT NULL)
    OR NOT EXISTS (SELECT FROM public.shop_warehouses WHERE tenant_id=shop)
    OR NOT EXISTS (SELECT FROM public.users u JOIN public.users_branches ub ON ub.user_id=u.id
        JOIN public.shop_branches b ON b.id=ub.branch_id JOIN public.shop_terminals t ON t.branch_id=b.id
        WHERE u.tenant_id=shop AND b.tenant_id=shop AND t.tenant_id=shop AND ub.is_default
        AND u.role='admin' AND u.username='trial_owner' AND u.user_selected_branch_id=b.id AND u.is_active)
    OR EXISTS (SELECT FROM public.users WHERE tenant_id=other_shop)
    OR EXISTS (SELECT FROM public.accounts WHERE tenant_id=other_shop) THEN
    RAISE EXCEPTION 'Setup or first shop isolation failed';
  END IF;
  PERFORM set_config('app.current_tenant_id',other_shop,true);
  IF NOT EXISTS (SELECT FROM public.users WHERE tenant_id=other_shop AND username='trial_owner')
     OR EXISTS (SELECT FROM public.users WHERE tenant_id=shop)
     OR EXISTS (SELECT FROM public.accounts WHERE tenant_id=shop) THEN
    RAISE EXCEPTION 'Second shop isolation failed';
  END IF;
END;
$test$;
SELECT current_user AS tested_role, 'PASS' AS company_setup;
ROLLBACK;
SELECT count(*) AS companies, count(*) FILTER (WHERE slug IN ('trial-shop-090','trial-second-090')) AS trial_shops_left,
       (SELECT count(*) FROM public.schema_migrations) AS migrations,
       to_regprocedure('public.platform_save_company(text,text,text,jsonb,text,jsonb)') IS NULL AS migration_rolled_back
FROM public.tenants;
