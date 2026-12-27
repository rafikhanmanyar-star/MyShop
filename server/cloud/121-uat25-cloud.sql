-- Cloud 1.2.16 upgrade (UAT25). Executed by myshop_migrator after the shared migrations 114, 116, 117 and 118, in the
-- same transaction. Brings the Cloud schema to what the 1.2.16 API reads (posting approvals, request demand units,
-- delivery code and invoice reference) and moves the readiness bit to the 1.2.16 history.
GRANT SELECT,INSERT,UPDATE ON public.expense_receipt_review TO myshop_api;
-- UAT26 CL-N5: the shop owner edits its own online-ordering rules. Platform setup keeps provisioning the settings row
-- (no runtime INSERT); the API role may update only the ordering-rule columns, never the SMS provider credentials or the
-- sign-up verification switch (tenant-isolated by the existing policy). Existing companies get their switched-off row now.
GRANT UPDATE(is_enabled,minimum_order_amount,delivery_fee,free_delivery_above,max_delivery_radius_km,auto_confirm_orders,
  order_acceptance_start,order_acceptance_end,estimated_delivery_minutes,rider_assignment_mode,pending_reservation_ttl_minutes,updated_at)
  ON public.mobile_ordering_settings TO myshop_api;
INSERT INTO public.mobile_ordering_settings(tenant_id)
  SELECT t.id FROM public.tenants t WHERE NOT EXISTS (SELECT 1 FROM public.mobile_ordering_settings m WHERE m.tenant_id = t.id);
CREATE OR REPLACE FUNCTION public.platform_save_company(
  actor_id text, actor_name text, target_id text, profile jsonb,
  admin_hash text, chart jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $company$
DECLARE
  company public.tenants%ROWTYPE;
  company_id text := coalesce(target_id, 'tenant_' || gen_random_uuid()::text);
  admin_id text := 'user_' || gen_random_uuid()::text;
  main_id text;
  company_label text;
  shop_key text;
  contact_email text;
  zone text;
  account_row record;
  parent_id text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins a
                 WHERE a.id = actor_id AND a.username = actor_name) THEN
    RAISE EXCEPTION 'Platform sign-in required' USING ERRCODE = 'P0901';
  END IF;
  IF jsonb_typeof(profile) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid profile' USING ERRCODE = '22023';
  END IF;

  -- Serialize duplicate checks across setup requests, including case variants.
  PERFORM pg_advisory_xact_lock(90090, 1);
  IF target_id IS NOT NULL THEN
    SELECT * INTO company FROM public.tenants t WHERE t.id = target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Unknown company' USING ERRCODE = 'P0902';
    END IF;
    IF admin_hash IS NOT NULL OR chart IS NOT NULL OR
       profile ?| ARRAY['adminName','username','password'] THEN
      RAISE EXCEPTION 'Profile updates only' USING ERRCODE = '22023';
    END IF;
  END IF;

  company_label := btrim(coalesce(profile->>'company_name', company.company_name, company.name));
  shop_key := lower(btrim(coalesce(profile->>'slug', company.slug)));
  contact_email := lower(btrim(coalesce(profile->>'email', company.email)));
  zone := coalesce(profile->>'timezone', company.timezone);
  IF coalesce(length(company_label), 0) NOT BETWEEN 1 AND 120
     OR coalesce(shop_key,'') !~ '^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$'
     OR shop_key LIKE '%--%' OR shop_key IN ('api','platform-admin','admin','uploads','www')
     OR coalesce(contact_email,'') !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
     OR length(contact_email) > 254
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = zone) THEN
    RAISE EXCEPTION 'Invalid profile' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id <> company_id
             AND lower(btrim(coalesce(t.company_name,t.name))) = lower(company_label)) THEN
    RAISE EXCEPTION 'Company name taken' USING ERRCODE = '23505', CONSTRAINT = 'company_name';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id <> company_id
             AND lower(btrim(t.email)) = contact_email) THEN
    RAISE EXCEPTION 'Email taken' USING ERRCODE = '23505', CONSTRAINT = 'email';
  END IF;
  -- Tenant IDs and branch links also participate in login / shop discovery.
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE lower(t.id) = shop_key
             OR (t.id <> company_id AND lower(btrim(t.slug)) = shop_key))
     OR EXISTS (SELECT 1 FROM public.shop_branches b JOIN public.tenants t ON t.id=b.tenant_id
                WHERE t.id <> company_id AND
                (lower(btrim(b.slug)) = shop_key OR
                 lower(t.slug || '-' || regexp_replace(b.code, '[^a-zA-Z0-9]+', '-', 'g')) = shop_key))
     OR EXISTS (SELECT 1 FROM public.tenants t WHERE t.id <> company_id
                AND lower(t.slug) = shop_key || '-main') THEN
    RAISE EXCEPTION 'Shop code taken' USING ERRCODE = '23505', CONSTRAINT = 'slug';
  END IF;

  IF target_id IS NULL THEN
    IF coalesce(profile->>'username','') !~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{2,47}$'
       OR coalesce(length(btrim(profile->>'adminName')),0) NOT BETWEEN 1 AND 100
       OR coalesce(admin_hash,'') !~ '^[$]2[aby][$]12[$][./A-Za-z0-9]{53}$'
       OR jsonb_typeof(chart) IS DISTINCT FROM 'array' OR jsonb_array_length(chart) NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Invalid setup' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.tenants(id,name,company_name,email,slug,timezone,phone,address)
      VALUES(company_id,company_label,company_label,contact_email,shop_key,zone,
             profile->>'phone',profile->>'address') RETURNING * INTO company;
    INSERT INTO public.shop_branches(tenant_id,code,name,slug,timezone,location,contact_no,manager_name)
      VALUES(company_id,'MAIN','Main branch',shop_key,zone,company.address,company.phone,profile->>'adminName')
      RETURNING id INTO main_id;
    INSERT INTO public.shop_terminals(tenant_id,branch_id,name,code)
      VALUES(company_id,main_id,'Terminal 1','POS-01');
    INSERT INTO public.shop_warehouses(tenant_id,name,code)
      VALUES(company_id,'Main warehouse','MAIN');
    INSERT INTO public.shop_policies(tenant_id) VALUES(company_id);
    -- UAT26 CL-N5: the platform provisions the online-ordering settings row (switched off); the owner then edits the
    -- ordering rules through column grants. The API role never inserts settings rows.
    INSERT INTO public.mobile_ordering_settings(tenant_id) VALUES(company_id) ON CONFLICT (tenant_id) DO NOTHING;
    INSERT INTO public.users(id,tenant_id,username,name,role,password,email,user_selected_branch_id)
      VALUES(admin_id,company_id,profile->>'username',profile->>'adminName','admin',admin_hash,contact_email,main_id);
    INSERT INTO public.users_branches(user_id,branch_id,role,is_default)
      VALUES(admin_id,main_id,'admin',true);

    -- The application supplies its existing default chart, never request data.
    FOR account_row IN
      SELECT * FROM jsonb_to_recordset(chart) AS c(
        code text, name text, type text, normal_balance text, level integer, parent_code text
      ) ORDER BY c.level, c.code
    LOOP
      parent_id := NULL;
      IF account_row.level > 1 THEN
        SELECT a.id INTO STRICT parent_id FROM public.accounts a
          WHERE a.tenant_id = company_id AND a.code = account_row.parent_code;
      END IF;
      INSERT INTO public.accounts(tenant_id,name,code,type,normal_balance,level,parent_account_id)
        VALUES(company_id,account_row.name,account_row.code,account_row.type,
               account_row.normal_balance,account_row.level,parent_id);
    END LOOP;
  ELSE
    -- Stable login links. A profile edit cannot reassign a slug or change credentials.
    IF company.slug IS NOT NULL AND shop_key IS DISTINCT FROM company.slug THEN
      RAISE EXCEPTION 'Shop code cannot be changed' USING ERRCODE = '22023';
    END IF;
    UPDATE public.tenants t SET
      company_name = company_label,
      name = CASE WHEN t.name = t.company_name THEN company_label ELSE t.name END,
      slug = shop_key, email = contact_email, timezone = zone,
      phone = CASE WHEN profile ? 'phone' THEN profile->>'phone' ELSE t.phone END,
      address = CASE WHEN profile ? 'address' THEN profile->>'address' ELSE t.address END,
      logo_url = CASE WHEN profile ? 'logo_url' THEN profile->>'logo_url' ELSE t.logo_url END,
      brand_color = CASE WHEN profile ? 'brand_color' THEN profile->>'brand_color' ELSE t.brand_color END,
      updated_at = clock_timestamp()
      WHERE t.id = company_id RETURNING * INTO company;
  END IF;
  RETURN to_jsonb(company);
END;
$company$;

DROP POLICY IF EXISTS tenant_isolation ON public.expense_receipt_review;
CREATE POLICY tenant_isolation ON public.expense_receipt_review
  USING (tenant_id = NULLIF(public.get_current_tenant_id(), ''))
  WITH CHECK (tenant_id = NULLIF(public.get_current_tenant_id(), ''));
CREATE OR REPLACE VIEW cloud_schema_ready AS SELECT
  (SELECT count(*) FROM cloud_migration_hashes)=39
  AND (SELECT count(*) FROM schema_migrations)=39
  AND EXISTS(SELECT FROM cloud_upgrade_proof WHERE version='1.2.15')
  AND EXISTS(SELECT FROM cloud_upgrade_proof WHERE version='1.2.16')
  AND (SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname='public' AND rowsecurity)=122
  AS ready;
GRANT SELECT ON cloud_schema_ready TO myshop_api;
