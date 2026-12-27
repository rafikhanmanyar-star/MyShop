-- Synthetic test only. All fixture writes and additional test permissions roll back.
BEGIN;
SET LOCAL ROLE myshop_migrator;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['a','b'] LOOP
    INSERT INTO tenants(id,name,email) VALUES(t,t,t||'@example.invalid');
    INSERT INTO users(id,tenant_id,username,name,role) VALUES(t,t,t,t,'admin');
    INSERT INTO held_sales(id,tenant_id,sale_number,payload,reason_code,reason_text) VALUES(t,t,'same','{}','x','x');
    INSERT INTO shop_branches(id,tenant_id,name,code) VALUES(t,t,t,t);
    INSERT INTO shop_terminals(id,tenant_id,branch_id,name,code) VALUES(t,t,t,t,t);
    INSERT INTO cashier_shifts(id,tenant_id,cashier_id,terminal_id) VALUES(t,t,t,t);
    INSERT INTO shift_overage_settlements(tenant_id,shift_id,held_sale_id,amount) VALUES(t,t,t,1);
    INSERT INTO idempotency_keys VALUES(t,'same','x','x',t);
    INSERT INTO terminal_pair_requests(id,tenant_id,device_id,device_name,code) VALUES(t,t,t,t,t);
    INSERT INTO cash_opening_balances(tenant_id,drawer_amount,safe_amount,recorded_by) VALUES(t,0,0,t);
    INSERT INTO cash_reconciliations(tenant_id,counted_drawer,counted_safe,books_drawer,books_safe,
      drawer_difference,safe_difference,source,reason,preview_hash,recorded_by) VALUES(t,0,0,0,0,0,0,'{}','x','x',t);
    INSERT INTO migration_packages(tenant_id,package_id,content_hash,format_version) VALUES(t,t,t,1);
    INSERT INTO migration_package_items(tenant_id,package_id,kind,source_key) VALUES(t,t,'sku','same');
    INSERT INTO migration_package_attempts(tenant_id,package_id,outcome) VALUES(t,t,'test');
    INSERT INTO restore_records(tenant_id,restore_id,content_hash,manifest_sha256,format_version)
      VALUES(t,t,t,t,1);
  END LOOP;
END $$;
SET LOCAL ROLE myshop_api;
DO $$
BEGIN
  IF has_table_privilege('backup_settings','SELECT') OR has_table_privilege('db_conventions','UPDATE')
     OR has_table_privilege('restore_records','SELECT') OR has_table_privilege('audit_log','DELETE')
     OR NOT has_table_privilege('supplier_payments','SELECT') OR NOT has_table_privilege('purchase_bill_payments','SELECT')
     THEN RAISE EXCEPTION 'grant mismatch'; END IF;
END $$;
SET LOCAL ROLE myshop_migrator;
-- Test policy enforcement independently of the more restrictive runtime ACL.
GRANT SELECT,INSERT,UPDATE,DELETE ON held_sales,shift_overage_settlements,idempotency_keys,
 terminal_pair_requests,cash_opening_balances,cash_reconciliations,migration_packages,
 migration_package_items,migration_package_attempts,restore_records TO myshop_api;
SET LOCAL ROLE myshop_api;
DO $$
DECLARE t text; s text; n int;
BEGIN
  FOREACH s IN ARRAY ARRAY['','a','b'] LOOP
    PERFORM set_config('app.current_tenant_id',s,true);
    FOREACH t IN ARRAY ARRAY['held_sales','shift_overage_settlements','idempotency_keys','terminal_pair_requests',
      'cash_opening_balances','cash_reconciliations','migration_packages','migration_package_items',
      'migration_package_attempts','restore_records'] LOOP
      EXECUTE format('SELECT count(*) FROM %I WHERE tenant_id<>$1',t) INTO n USING s;
      IF n<>0 THEN RAISE EXCEPTION 'read leak %',t; END IF;
      EXECUTE format('DELETE FROM %I WHERE tenant_id<>$1',t) USING s;
      GET DIAGNOSTICS n=ROW_COUNT;
      IF n<>0 THEN RAISE EXCEPTION 'delete leak %',t; END IF;
      EXECUTE format('UPDATE %I SET tenant_id=tenant_id',t);
      GET DIAGNOSTICS n=ROW_COUNT;
      IF n<>(CASE WHEN s='' THEN 0 ELSE 1 END) THEN RAISE EXCEPTION 'update mismatch % %',t,n; END IF;
      IF s<>'' THEN
        BEGIN
          EXECUTE format('UPDATE %I SET tenant_id=$1',t) USING CASE s WHEN 'a' THEN 'b' ELSE 'a' END;
          RAISE EXCEPTION 'tenant reassignment %',t;
        EXCEPTION WHEN insufficient_privilege THEN NULL; END;
      END IF;
    END LOOP;
    BEGIN
      INSERT INTO idempotency_keys(tenant_id,idem_key,scope,request_hash)
        VALUES(CASE s WHEN 'b' THEN 'a' ELSE 'b' END,'bad','x','x');
      RAISE EXCEPTION 'foreign insert';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN
    INSERT INTO idempotency_keys(tenant_id,idem_key,scope,request_hash,user_id) VALUES('b','bad','x','x','a');
    RAISE EXCEPTION 'foreign user';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO migration_package_items(tenant_id,package_id,kind,source_key) VALUES('b','a','sku','bad');
    RAISE EXCEPTION 'foreign package';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
END $$;
ROLLBACK;
