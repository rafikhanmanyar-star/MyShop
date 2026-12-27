-- Read-only operator preflight. Run manually with psql -X and a metadata reader.
-- Does not read business rows, settings values, connection strings or password columns.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';
SET LOCAL search_path=pg_catalog;
SELECT current_setting('server_version_num') AS version,current_setting('TimeZone') AS session_zone,
 current_setting('transaction_read_only') AS read_only;
SELECT extname,extversion FROM pg_extension ORDER BY 1;
SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ledger,
       to_regclass('public.cloud_migration_hashes') IS NOT NULL AS hashes \gset
\if :ledger
SELECT name,applied_at FROM public.schema_migrations ORDER BY name;
SELECT left(name,3) AS prefix,count(*) AS files FROM public.schema_migrations
 GROUP BY 1 HAVING count(*)>1 OR left(name,3)='107';
\endif
\if :hashes
SELECT name,sha256,origin FROM public.cloud_migration_hashes ORDER BY name;
\endif
SELECT c.relname,c.relkind,pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity,c.relforcerowsecurity,
 (SELECT count(*) FROM pg_policy WHERE polrelid=c.oid) AS policy_count,
 EXISTS(SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped) AS has_tenant_key
 FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m') ORDER BY 1;
SELECT c.relname,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.atthasdef,
 md5(pg_get_expr(d.adbin,d.adrelid)) AS default_fingerprint
 FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
 LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
 WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
 AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2;
SELECT conrelid::regclass,conname,contype,convalidated,pg_get_constraintdef(oid)
 FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2;
SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2;
SELECT tablename,policyname,permissive,roles,cmd,qual,with_check
 FROM pg_policies WHERE schemaname='public' ORDER BY 1,2;
SELECT rolname,rolcanlogin,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication,
 has_database_privilege(oid,current_database(),'CONNECT') AS connect,
 has_schema_privilege(oid,'public','USAGE') AS usage,has_schema_privilege(oid,'public','CREATE') AS create_schema
 FROM pg_roles WHERE rolname LIKE 'myshop%' ORDER BY 1;
SELECT m.rolname AS member,g.rolname AS inherits_or_can_set_role
 FROM pg_roles m CROSS JOIN pg_roles g WHERE m.rolname LIKE 'myshop%' AND m.oid<>g.oid
 AND pg_has_role(m.oid,g.oid,'MEMBER') ORDER BY 1,2;
SELECT r.rolname,c.relname,string_agg(p,',' ORDER BY p) FILTER(WHERE has_table_privilege(r.oid,c.oid,p)) AS effective
 FROM pg_roles r CROSS JOIN pg_class c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) p
 WHERE r.rolname LIKE 'myshop%' AND c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m')
 GROUP BY 1,2 ORDER BY 1,2;
SELECT r.rolname,c.relname,a.attname,p FROM pg_roles r CROSS JOIN pg_class c
 JOIN pg_attribute a ON a.attrelid=c.oid CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
 WHERE r.rolname LIKE 'myshop%' AND c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v')
 AND a.attnum>0 AND NOT a.attisdropped AND NOT has_table_privilege(r.oid,c.oid,p)
 AND has_column_privilege(r.oid,c.oid,a.attnum,p) ORDER BY 1,2,3,4;
SELECT r.rolname,p.oid::regprocedure,pg_get_userbyid(p.proowner) AS owner,p.prosecdef,
 has_function_privilege(r.oid,p.oid,'EXECUTE') AS execute
 FROM pg_roles r CROSS JOIN pg_proc p WHERE r.rolname LIKE 'myshop%' AND p.pronamespace='public'::regnamespace ORDER BY 1,2;
-- Explicitly check both previously authorized SELECT grants. Missing objects or role fail closed.
SELECT t,coalesce(has_table_privilege(to_regrole('myshop_api')::oid,to_regclass('public.'||t)::oid,'SELECT'),false)
 AS effective_myshop_api_select FROM (VALUES ('supplier_payments'),('purchase_bill_payments')) names(t);
ROLLBACK;
