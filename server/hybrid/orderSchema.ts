import type {Pool} from 'pg';
import {install,policy,check} from './store.js';
import {queues,revision2} from './queue.js';
import {capture} from './capture.js';
import {shopCatalogue,hostCatalogue} from './catalogueSchema.js';

const common=`
 CREATE TABLE hybrid.orders(
  tenant text,branch text,id uuid,customer text NOT NULL,cart uuid NOT NULL,request jsonb NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','awaiting','accepted','review','cancelled','declined','expired','changed')),
  version int NOT NULL DEFAULT 0,requested boolean NOT NULL DEFAULT false,reason text,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),expires timestamptz,
  PRIMARY KEY(tenant,branch,id),UNIQUE(tenant,branch,customer,cart),
  FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 CREATE TABLE hybrid.transitions(
   tenant text,branch text,id uuid,version int,state text NOT NULL,actor text NOT NULL,reason text,
   at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(tenant,branch,id,version),
   FOREIGN KEY(tenant,branch,id) REFERENCES hybrid.orders(tenant,branch,id));
 ${policy('orders')}
 ${policy('transitions')}
 GRANT SELECT,INSERT ON hybrid.orders,hybrid.transitions TO hybrid_worker;
 GRANT UPDATE(version,state,requested,reason,expires) ON hybrid.orders TO hybrid_worker;
 CREATE INDEX order_waiting ON hybrid.orders(tenant,branch,expires) WHERE state='awaiting';`;

const local=common+`
 CREATE TABLE hybrid.holds(
   tenant text,branch text,id uuid,product text,warehouse text NOT NULL,quantity numeric(15,2) NOT NULL CHECK(quantity>0),
   released timestamptz,PRIMARY KEY(tenant,branch,id,product),
   FOREIGN KEY(tenant,branch,id) REFERENCES hybrid.orders(tenant,branch,id));
 ${policy('holds')}
 GRANT SELECT,INSERT,UPDATE(released) ON hybrid.holds TO hybrid_worker;
 CREATE FUNCTION hybrid.lock_stock(target text, products text[]) RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE n integer;
 BEGIN
   PERFORM i.id FROM hybrid.mapping m JOIN hybrid.publication p USING(tenant,branch)
     JOIN public.shop_inventory i ON i.tenant_id=m.local_tenant AND i.warehouse_id=p.warehouse
     JOIN public.shop_products a ON a.tenant_id=i.tenant_id AND a.id=i.product_id
     WHERE m.tenant=current_setting('bridge.tenant') AND m.branch=current_setting('bridge.branch')
       AND p.warehouse=target AND i.product_id=ANY(products)
     ORDER BY i.product_id FOR UPDATE OF i FOR SHARE OF p,a;
   GET DIAGNOSTICS n=ROW_COUNT;
   RETURN n;
 END $$;
 CREATE FUNCTION hybrid.adjust_hold() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE delta numeric;
 BEGIN
   IF NEW.tenant IS DISTINCT FROM current_setting('bridge.tenant') OR NEW.branch IS DISTINCT FROM current_setting('bridge.branch')
     THEN RAISE EXCEPTION 'hold scope'; END IF;
   IF TG_OP='INSERT' THEN
     IF NEW.released IS NOT NULL OR NOT EXISTS(SELECT FROM hybrid.publication
       WHERE tenant=NEW.tenant AND branch=NEW.branch AND warehouse=NEW.warehouse)
       THEN RAISE EXCEPTION 'hold mapping'; END IF;
     delta=NEW.quantity;
   ELSE
     IF OLD.released IS NOT NULL OR NEW.released IS NULL THEN RAISE EXCEPTION 'hold already released'; END IF;
     delta=-OLD.quantity;
   END IF;
   UPDATE public.shop_inventory i SET quantity_reserved=coalesce(i.quantity_reserved,0)+delta,updated_at=now()
     FROM hybrid.mapping m WHERE m.tenant=NEW.tenant AND m.branch=NEW.branch AND i.tenant_id=m.local_tenant
       AND i.product_id=NEW.product AND i.warehouse_id=NEW.warehouse
       AND coalesce(i.quantity_reserved,0)+delta>=0
       AND (delta<0 OR coalesce(i.quantity_reserved,0)+delta<=i.quantity_on_hand);
   IF NOT FOUND THEN RAISE EXCEPTION 'inventory reconciliation required'; END IF;
   RETURN NEW;
 END $$;
 REVOKE ALL ON FUNCTION hybrid.adjust_hold(),hybrid.lock_stock(text,text[]) FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION hybrid.lock_stock(text,text[]) TO hybrid_worker;
 CREATE TRIGGER reserve_stock BEFORE INSERT OR UPDATE ON hybrid.holds
   FOR EACH ROW EXECUTE FUNCTION hybrid.adjust_hold();
`;
// Append to the checksummed shop plan. Keep tax identity and all other settings local.
const taxProjection=`
 CREATE VIEW hybrid.item_tax WITH (security_barrier) AS
 SELECT p.id,CASE WHEN s.sales_tax_registered THEN coalesce(p.tax_rate,0) ELSE 0 END AS rate,
   coalesce(s.tax_inclusive,false) AS inclusive,
   NOT coalesce(s.sales_tax_needs_review,false)
   AND (NOT coalesce(s.sales_tax_registered,false) OR
     (nullif(btrim(s.sales_tax_registration_no),'') IS NOT NULL AND s.tax_inclusive IS NOT NULL)) AS verified
 FROM hybrid.mapping m JOIN public.shop_products p ON p.tenant_id=m.local_tenant
 LEFT JOIN public.shop_policies s ON s.tenant_id=m.local_tenant
 WHERE m.tenant=current_setting('bridge.tenant',true) AND m.branch=current_setting('bridge.branch',true);
 GRANT SELECT ON hybrid.item_tax TO hybrid_worker;
 CREATE TRIGGER catalogue_dirty AFTER INSERT OR UPDATE OR DELETE ON public.shop_policies
 FOR EACH ROW EXECUTE FUNCTION hybrid.mark_dirty();`;
const host=common+`
 ALTER TABLE hybrid.catalogue ADD COLUMN order_peer boolean NOT NULL DEFAULT false;
 GRANT SELECT(order_peer) ON hybrid.catalogue TO hybrid_reader;`;

// Append only. The bridge can deliver evidence, never write the POS books or lot allocations.
const dispatch=`
 CREATE TABLE hybrid.dispatch(
   tenant text,branch text,id uuid,assignment uuid NOT NULL,rider text NOT NULL,
   stage text NOT NULL CHECK(stage IN ('assigned','authorized','transit','failed','inspected','invoiced')),
   ticket jsonb NOT NULL DEFAULT '{}', proof jsonb, unverified jsonb, pin text, attempts int NOT NULL DEFAULT 0,
   updated timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(tenant,branch,id),UNIQUE(tenant,branch,assignment),
   FOREIGN KEY(tenant,branch,id) REFERENCES hybrid.orders(tenant,branch,id));
 ${policy('dispatch')}
 GRANT SELECT ON hybrid.dispatch TO hybrid_worker; `;
const shopDispatch=dispatch+`
 ALTER TABLE hybrid.orders ADD COLUMN accepted_lines jsonb;
 GRANT UPDATE(accepted_lines) ON hybrid.orders TO hybrid_worker;
 GRANT UPDATE(proof,unverified,updated,stage) ON hybrid.dispatch TO hybrid_worker;
 CREATE TABLE hybrid.custody(
   tenant text,branch text,id uuid,lot uuid DEFAULT gen_random_uuid(),product text NOT NULL,
   warehouse text NOT NULL,batch text,quantity numeric(15,4) NOT NULL CHECK(quantity>0),
   cost numeric(15,4) NOT NULL CHECK(cost>=0),inspection text,inspector text,
   PRIMARY KEY(tenant,branch,id,lot),FOREIGN KEY(tenant,branch,id) REFERENCES hybrid.dispatch(tenant,branch,id));
 CREATE TABLE hybrid.receipts(
   tenant text,branch text,id uuid,receipt uuid,tenant_id text NOT NULL,shift_id text NOT NULL,
   actor text NOT NULL,amount bigint NOT NULL CHECK(amount>0),received timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(tenant,branch,receipt),FOREIGN KEY(tenant,branch,id) REFERENCES hybrid.dispatch(tenant,branch,id));
 CREATE TABLE hybrid.posting(
   tenant text,branch text,day date,approved_by text NOT NULL,closed boolean NOT NULL DEFAULT false,
   PRIMARY KEY(tenant,branch,day),FOREIGN KEY(tenant,branch) REFERENCES hybrid.mapping(tenant,branch));
 ${policy('posting')}
 ${policy('custody')}
 ${policy('receipts')}
 GRANT SELECT ON hybrid.custody TO hybrid_worker;`;
const hostDispatch=dispatch+`
 GRANT INSERT,UPDATE ON hybrid.dispatch TO hybrid_worker;`;

// Separate append-only migration. Expose labels only within the existing local mapping.
const shopBrands=`
 CREATE VIEW hybrid.item_brand WITH (security_barrier) AS
 SELECT p.id,b.id brand_id,b.name brand
 FROM hybrid.mapping m JOIN public.shop_products p ON p.tenant_id=m.local_tenant
 JOIN public.shop_brands b ON b.id=p.brand_id AND b.tenant_id=p.tenant_id AND b.is_active
 WHERE m.tenant=current_setting('bridge.tenant',true) AND m.branch=current_setting('bridge.branch',true);
 GRANT SELECT ON hybrid.item_brand TO hybrid_worker;
 CREATE TRIGGER catalogue_dirty AFTER INSERT OR UPDATE OR DELETE ON public.shop_brands
 FOR EACH ROW EXECUTE FUNCTION hybrid.mark_dirty();`;

export async function migrateOrders(owner:Pool,side:'shop'|'host'){
  const role=side==='shop'?'hybrid_editor':'hybrid_reader';
  const r=await owner.query(`SELECT FROM pg_roles WHERE rolname=$1 AND NOT
    (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR pg_has_role(oid,current_user,'MEMBER')
     OR pg_has_role(oid,'hybrid_worker','MEMBER') OR pg_has_role(oid,'hybrid_control','MEMBER'))`,[role]);
  check(r.rowCount,'unsafe catalogue role');
  await install(owner,side,side==='shop'?[queues,revision2,capture,shopCatalogue,local,taxProjection,shopDispatch,shopBrands]:[queues,revision2,hostCatalogue,host,hostDispatch]);
}
