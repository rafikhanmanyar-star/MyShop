CREATE TABLE IF NOT EXISTS shop_count_reviews(
 id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
 tenant_id text NOT NULL REFERENCES tenants(id),
 warehouse_id text NOT NULL REFERENCES shop_warehouses(id),
 prepared_by text NOT NULL REFERENCES users(id),
 approved_by text REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 reviewed_at timestamptz,
 lines jsonb NOT NULL,
 results jsonb
);
ALTER TABLE shop_count_reviews ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON shop_count_reviews;
CREATE POLICY tenant_isolation ON shop_count_reviews FOR ALL USING(tenant_id=get_current_tenant_id()) WITH CHECK(tenant_id=get_current_tenant_id());
