-- Cloud tenant isolation. Leave global catalog, login and migration tables alone.
-- One atomic statement even when the migration runner uses autocommit.
DO $migration$
DECLARE
    target text;
    predicate text;
BEGIN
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
        -- Refuse to combine with unknown policies (permissive policies are ORed).
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target);
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies
                   WHERE schemaname = 'public' AND tablename = target) THEN
            RAISE EXCEPTION 'Review existing policies on public.% before applying 089', target;
        END IF;

        CASE target
        WHEN 'offer_items' THEN
            predicate := $expr$
                EXISTS (SELECT 1 FROM public.offers o
                        WHERE o.id = offer_items.offer_id
                          AND o.tenant_id = NULLIF(public.get_current_tenant_id(), ''))
                AND EXISTS (SELECT 1 FROM public.shop_products p
                            WHERE p.id = offer_items.product_id
                              AND p.tenant_id = NULLIF(public.get_current_tenant_id(), ''))
            $expr$;
        WHEN 'print_logs' THEN
            predicate := $expr$
                EXISTS (SELECT 1 FROM public.shop_sales s
                        WHERE s.id = print_logs.sale_id
                          AND s.tenant_id = NULLIF(public.get_current_tenant_id(), ''))
            $expr$;
        WHEN 'users_branches' THEN
            predicate := $expr$
                EXISTS (SELECT 1 FROM public.users u
                        WHERE u.id = users_branches.user_id
                          AND u.tenant_id = NULLIF(public.get_current_tenant_id(), ''))
                AND EXISTS (SELECT 1 FROM public.shop_branches b
                            WHERE b.id = users_branches.branch_id
                              AND b.tenant_id = NULLIF(public.get_current_tenant_id(), ''))
            $expr$;
        ELSE
            predicate := $expr$tenant_id = NULLIF(public.get_current_tenant_id(), '')$expr$;
        END CASE;

        EXECUTE format(
            'CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (%s) WITH CHECK (%s)',
            target, predicate, predicate
        );
    END LOOP;
END
$migration$;
