-- Baseline access by capability. Reject unexpected pre-existing authority.
DO $$
BEGIN
 IF has_table_privilege('myshop_api','tenants','INSERT,UPDATE,DELETE,TRUNCATE')
 OR has_table_privilege('myshop_api','platform_admins','INSERT,DELETE,TRUNCATE')
 OR has_table_privilege('myshop_api','users','INSERT,DELETE,TRUNCATE')
 OR EXISTS (SELECT FROM pg_auth_members WHERE member='myshop_api'::regrole)
 OR EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
   AND relkind='r' AND (relowner='myshop_api'::regrole OR has_table_privilege('myshop_api',oid,'TRUNCATE,TRIGGER,REFERENCES')))
 THEN RAISE EXCEPTION 'Unexpected runtime authority, inspect privileges'; END IF;
END $$;
GRANT SELECT ON tenants,platform_admins,users,users_branches,shop_terminals,shop_branches,
  roles,permissions,role_permissions,recipes,recipe_steps,recipe_categories,recipe_ingredients TO myshop_api;
GRANT UPDATE(login_status) ON users TO myshop_api;
GRANT UPDATE(password,updated_at) ON platform_admins TO myshop_api;
GRANT SELECT,INSERT ON print_logs,system_logs,shop_inventory_movements,cash_handover_logs,
  mobile_order_status_history,voice_order_status_history,feedback_replies,feedback_attachments,
  delivery_chat_messages,mobile_search_events,menu_planner_events TO myshop_api;
GRANT SELECT,INSERT,UPDATE ON shop_sales,shop_sale_items,shop_sales_returns,shop_sales_return_items,
  shop_inventory,inventory_batches,shop_policies,pos_settings,pos_receipt_settings,shop_warehouses,
  purchase_bills,purchase_bill_items,supplier_payments,purchase_bill_payments,expenses,khata_ledger,
  cashier_shifts,shift_expenses,customer_balance,shop_loyalty_members,transactions,
  shop_bank_accounts,contacts,customers,mobile_customers,mobile_orders,mobile_order_items,
  riders,delivery_orders,voice_orders,voice_order_settings,mobile_customer_heartbeats,
  mobile_customer_offer_usage,mobile_trending_search_terms,customer_feedback,feedback_ratings,
  product_requests,report_exports,report_aggregates,tenant_branding TO myshop_api;
GRANT SELECT ON mobile_ordering_settings TO myshop_api;
GRANT SELECT,INSERT,UPDATE,DELETE ON user_sessions,settings_edit_locks,shop_products,categories,
  shop_vendors,shop_brands,accounts,journal_entries,ledger_entries,expense_categories,
  recurring_expenses,procurement_demand_drafts,procurement_demand_draft_items,
  offers,offer_items,saved_reports,report_filter_presets,report_templates,
  mobile_registration_pending,push_subscriptions,user_saved_recipes,weekly_menus,weekly_menu_items,
  shopping_lists,shopping_list_items,menu_templates,menu_template_items,customer_menu_items,
  customer_menu_item_ingredients,menu_planner_inventory_gaps,budgets,budget_items,
  forecast_runs,product_forecasts,category_forecasts,cash_flow_forecasts TO myshop_api;
-- Expose one bit, never the operator's reconciliation evidence or registry.
CREATE VIEW cloud_schema_ready AS SELECT
  (SELECT count(*) FROM cloud_migration_hashes)=34
  AND (SELECT count(*) FROM schema_migrations)=34
  AND EXISTS(SELECT FROM cloud_upgrade_proof WHERE version='1.2.15')
  AND (SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname='public' AND rowsecurity)=121
  AS ready;
GRANT SELECT ON cloud_schema_ready TO myshop_api;
