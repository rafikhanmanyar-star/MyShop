\set ON_ERROR_STOP on
-- Run in a fresh psql session as the local database administrator, before applying 089.
-- Only synthetic records are used. All DDL, grants and rows roll back together.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;
SET LOCAL ROLE myshop_migrator;
DO $pre$
BEGIN
    IF current_database() <> 'myshop' OR
       (SELECT count(*) FROM public.schema_migrations) <> 7 OR
       (SELECT count(*) FROM pg_tables WHERE schemaname='public' AND rowsecurity) <> 82 THEN
        RAISE EXCEPTION 'Unexpected database or baseline. Check migration history and RLS first.';
    END IF;
END
$pre$;

\ir ../migrations/089-tenant-isolation.sql

-- Use the table owner for parent fixtures, then exercise actual API policies.
DO $fixtures$
DECLARE
    shop text;
BEGIN
    FOREACH shop IN ARRAY ARRAY['trial089a', 'trial089b'] LOOP
        INSERT INTO public.tenants(id,name,email) VALUES (shop,shop,shop || '@example.invalid');
        INSERT INTO public.users(id,tenant_id,username,name,role) VALUES (shop,shop,shop,shop,'admin');
        INSERT INTO public.shop_branches(id,tenant_id,name,code) VALUES (shop,shop,shop,shop);
        INSERT INTO public.shop_products(id,tenant_id,name,sku) VALUES (shop,shop,shop,shop);
        INSERT INTO public.shop_sales(id,tenant_id,sale_number,subtotal,tax_total,grand_total,payment_method)
            VALUES (shop,shop,shop,1,0,1,'Cash');
    END LOOP;
END
$fixtures$;

GRANT SELECT ON public.users, public.shop_branches, public.shop_products, public.shop_sales TO myshop_api;
GRANT SELECT, INSERT ON public.offers, public.offer_items, public.users_branches, public.print_logs TO myshop_api;
GRANT UPDATE (tenant_id) ON public.offers TO myshop_api;

SET LOCAL ROLE myshop_api;
DO $test$
DECLARE
    shop text;
    target text;
    visible_ids text[];
    expected_ids text[];
    bad_write text;
BEGIN
    IF current_user <> 'myshop_api' THEN RAISE EXCEPTION 'Wrong API role'; END IF;
    FOREACH target IN ARRAY ARRAY[
        'dashboard_widgets',
        'mobile_customer_offer_usage',
        'mobile_registration_pending',
        'mobile_search_events',
        'mobile_trending_search_terms',
        'offers',
        'report_exports',
        'report_filter_presets',
        'report_schedules',
        'report_templates',
        'saved_reports',
        'settings_edit_locks',
        'shop_sales_return_items',
        'shop_sales_returns',
        'offer_items',
        'print_logs',
        'users_branches'
    ] LOOP
        IF NOT row_security_active(format('public.%I', target)::regclass)
           OR NOT EXISTS (SELECT 1 FROM pg_policies
                          WHERE schemaname='public' AND tablename=target
                            AND policyname='tenant_isolation' AND cmd='ALL'
                            AND qual IS NOT NULL AND with_check IS NOT NULL) THEN
            RAISE EXCEPTION 'Missing active policy on %', target;
        END IF;
    END LOOP;

    FOREACH shop IN ARRAY ARRAY['trial089a', 'trial089b'] LOOP
        PERFORM set_config('app.current_tenant_id', shop, true);
        INSERT INTO public.offers(id,tenant_id,title,offer_type,start_date,end_date)
            VALUES (shop,shop,shop,'discount',now(),now()+interval '1 day');
        INSERT INTO public.offer_items(id,offer_id,product_id) VALUES (shop,shop,shop);
        INSERT INTO public.users_branches(id,user_id,branch_id) VALUES (shop,shop,shop);
        INSERT INTO public.print_logs(id,sale_id) VALUES (shop,shop);
    END LOOP;

    FOREACH shop IN ARRAY ARRAY['', 'trial089b', 'trial089a'] LOOP
        PERFORM set_config('app.current_tenant_id', shop, true);
        expected_ids := CASE WHEN shop = '' THEN NULL ELSE ARRAY[shop] END;
        FOREACH target IN ARRAY ARRAY['offers','offer_items','users_branches','print_logs'] LOOP
            EXECUTE format('SELECT array_agg(id ORDER BY id) FROM public.%I
                            WHERE id IN (''trial089a'',''trial089b'')', target)
                INTO visible_ids;
            IF visible_ids IS DISTINCT FROM expected_ids THEN
                RAISE EXCEPTION 'Unexpected % visibility under context "%"', target, shop;
            END IF;
        END LOOP;
    END LOOP;

    -- Still in A. Only a row security rejection counts as a successful negative test.
    FOREACH bad_write IN ARRAY ARRAY[
        $q$UPDATE public.offers SET tenant_id='trial089b' WHERE id='trial089a'$q$,
        $q$INSERT INTO public.offer_items(id,offer_id,product_id) VALUES ('bad1','trial089a','trial089b')$q$,
        $q$INSERT INTO public.offer_items(id,offer_id,product_id) VALUES ('bad2','trial089b','trial089a')$q$,
        $q$INSERT INTO public.users_branches(id,user_id,branch_id) VALUES ('bad3','trial089a','trial089b')$q$,
        $q$INSERT INTO public.users_branches(id,user_id,branch_id) VALUES ('bad4','trial089b','trial089a')$q$,
        $q$INSERT INTO public.print_logs(id,sale_id) VALUES ('bad5','trial089b')$q$
    ] LOOP
        BEGIN
            EXECUTE bad_write;
            RAISE EXCEPTION 'Expected rejection of %', bad_write;
        EXCEPTION WHEN insufficient_privilege THEN
            IF SQLERRM NOT LIKE '%row-level security%' THEN RAISE; END IF;
        END;
    END LOOP;
END
$test$;
SELECT current_user AS tested_role, 'PASS' AS isolation, count(*) AS trial_rls
FROM pg_tables WHERE schemaname='public' AND rowsecurity;
ROLLBACK;
SELECT count(*) AS rls_after_rollback,
       (SELECT count(*) FROM public.schema_migrations) AS migrations_after_rollback,
       (SELECT count(*) FROM public.tenants WHERE id IN ('trial089a','trial089b')) AS trial_shops_left
FROM pg_tables WHERE schemaname='public' AND rowsecurity;
