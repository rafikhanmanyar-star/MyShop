import type { Pool } from 'pg';
import { install, policy } from './store.js';
import { queues, revision2 } from './queue.js';
import { capture } from './capture.js';

// Keep the foundation checksums byte-for-byte intact. Each side has its own next version.
const common = `
 CREATE TABLE hybrid.asset(
   tenant text, branch text, id uuid, version uuid NOT NULL, owner_id text NOT NULL,
   class text NOT NULL CHECK(class IN ('original','thumbnail','banner','voice','invoice','proof')),
   mime text NOT NULL, bytes int NOT NULL CHECK(bytes>0), sha text NOT NULL CHECK(sha ~ '^[0-9a-f]{64}$'),
   readers text[] NOT NULL DEFAULT '{}', published boolean NOT NULL DEFAULT false,
   PRIMARY KEY(tenant,branch,id), FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch),
   CHECK(NOT published OR class IN ('thumbnail','banner')));
 ${policy('asset')}
 GRANT SELECT ON hybrid.asset TO hybrid_worker;
`;
const relation = (name:string, columns:string, key='')=>`
 CREATE TABLE hybrid.${name}(tenant text,branch text,${columns},
 PRIMARY KEY(tenant,branch${key}),FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 ${policy(name)}`;

const mapped = `m.tenant=current_setting('bridge.tenant',true) AND m.branch=current_setting('bridge.branch',true)`;
const siteGrant = (role:string)=>`
 GRANT USAGE ON SCHEMA hybrid TO ${role};
 GRANT SELECT(tenant,branch,installation,status,paused,review,generation) ON hybrid.site TO ${role};`;
export const shopCatalogue = common + siteGrant('hybrid_editor') + `
 ${relation('publication','warehouse text, safety numeric(15,4) NOT NULL DEFAULT 1 CHECK(safety>=0)')}
 ${relation('department','category text, enabled boolean NOT NULL DEFAULT false',',category')}
 ${relation('listing',`product text, visible boolean, suspended boolean NOT NULL DEFAULT false,
   title text, department text, price numeric(15,2) CHECK(price>0), safety numeric(15,4) CHECK(safety>=0),
   maximum numeric(15,4) CHECK(maximum>0), ratio int NOT NULL DEFAULT 1 CHECK(ratio>0),
   step numeric(15,4) CHECK(step>0), image uuid,
   FOREIGN KEY(tenant,branch,image) REFERENCES hybrid.asset(tenant,branch,id)`,',product')}
 ${relation('dirty','xid xid8 DEFAULT pg_current_xact_id()',',xid')}
 ${relation('export_state','hash text NOT NULL, serial bigint NOT NULL')}
 GRANT SELECT ON hybrid.mapping,hybrid.publication,hybrid.department,hybrid.listing TO hybrid_editor,hybrid_worker;
 GRANT INSERT,UPDATE ON hybrid.publication,hybrid.department,hybrid.listing TO hybrid_editor;
 GRANT SELECT,INSERT ON hybrid.asset TO hybrid_editor;
 GRANT SELECT,DELETE ON hybrid.dirty TO hybrid_worker;
 GRANT SELECT,INSERT,UPDATE ON hybrid.export_state TO hybrid_worker;
 CREATE VIEW hybrid.warehouses WITH (security_barrier) AS
 SELECT w.id,w.name FROM hybrid.mapping m
 JOIN public.shop_branches b ON b.tenant_id=m.local_tenant AND b.id=m.local_branch AND lower(b.status)='active'
 JOIN public.shop_warehouses w ON w.tenant_id=b.tenant_id AND w.is_active
 WHERE ${mapped} AND NOT EXISTS(SELECT 1 FROM public.shop_branches other
 WHERE other.tenant_id=w.tenant_id AND other.id=w.id AND other.id<>b.id);
 CREATE VIEW hybrid.categories WITH (security_barrier) AS
 SELECT a.id,a.name,a.parent_id,a.archived_at IS NULL AS active FROM hybrid.mapping m
 JOIN public.categories a ON a.tenant_id=m.local_tenant AND a.type='product' AND a.deleted_at IS NULL
 WHERE ${mapped};
 CREATE VIEW hybrid.items WITH (security_barrier) AS
 SELECT p.id,p.name,p.category_id,p.subcategory_id,p.is_active,p.unit,p.retail_price,
   greatest(0,least(i.quantity_on_hand,CASE WHEN lots.n>0 THEN lots.good ELSE i.quantity_on_hand END)
     - greatest(0,i.quantity_reserved)) AS net
 FROM hybrid.mapping m JOIN public.shop_products p ON p.tenant_id=m.local_tenant
 LEFT JOIN hybrid.publication cfg ON cfg.tenant=m.tenant AND cfg.branch=m.branch
 LEFT JOIN public.shop_inventory i ON i.tenant_id=p.tenant_id AND i.product_id=p.id AND i.warehouse_id=cfg.warehouse
 LEFT JOIN LATERAL (
   SELECT count(*) n,coalesce(sum(quantity_remaining) FILTER(WHERE quantity_remaining>0
     AND (expiry_date IS NULL OR expiry_date>=CURRENT_DATE)),0) AS good
   FROM public.inventory_batches l WHERE l.tenant_id=p.tenant_id AND l.product_id=p.id AND l.warehouse_id=cfg.warehouse
 ) lots ON true WHERE ${mapped};
 GRANT SELECT ON hybrid.items,hybrid.categories,hybrid.warehouses TO hybrid_editor,hybrid_worker;

 CREATE FUNCTION hybrid.validate_listing() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
   IF TG_TABLE_NAME='publication' THEN
     IF NEW.warehouse IS NOT NULL AND NOT EXISTS(SELECT FROM hybrid.warehouses WHERE id=NEW.warehouse)
       THEN RAISE EXCEPTION 'warehouse'; END IF;
   ELSIF TG_TABLE_NAME='department' THEN
     IF NOT EXISTS(SELECT FROM hybrid.categories WHERE id=NEW.category) THEN RAISE EXCEPTION 'category'; END IF;
   ELSE
     IF NOT EXISTS(SELECT FROM hybrid.items WHERE id=NEW.product) THEN RAISE EXCEPTION 'product'; END IF;
     IF NEW.image IS NOT NULL AND NOT EXISTS(SELECT FROM hybrid.asset WHERE id=NEW.image AND class='thumbnail'
       AND owner_id=NEW.product) THEN RAISE EXCEPTION 'image'; END IF;
   END IF;
   RETURN NEW;
 END $$;
 CREATE FUNCTION hybrid.mark_dirty() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
 BEGIN
   IF TG_TABLE_SCHEMA='hybrid' THEN
     INSERT INTO hybrid.dirty(tenant,branch) VALUES(NEW.tenant,NEW.branch) ON CONFLICT DO NOTHING;
   ELSE
     INSERT INTO hybrid.dirty(tenant,branch) SELECT tenant,branch FROM hybrid.mapping
       WHERE local_tenant IN (OLD.tenant_id,NEW.tenant_id) ON CONFLICT DO NOTHING;
   END IF;
   RETURN NULL;
 END $$;
 REVOKE ALL ON FUNCTION hybrid.mark_dirty(),hybrid.validate_listing() FROM PUBLIC;
 ${['publication','department','listing'].map(t=>`
 CREATE TRIGGER validate BEFORE INSERT OR UPDATE ON hybrid.${t} FOR EACH ROW EXECUTE FUNCTION hybrid.validate_listing();
 CREATE TRIGGER invalidate AFTER INSERT OR UPDATE ON hybrid.${t} FOR EACH ROW EXECUTE FUNCTION hybrid.mark_dirty();`).join('')}
 ${['shop_inventory','inventory_batches','shop_products','categories','shop_warehouses','shop_branches'].map(t=>`
 CREATE TRIGGER catalogue_dirty AFTER INSERT OR UPDATE OR DELETE ON public.${t}
 FOR EACH ROW EXECUTE FUNCTION hybrid.mark_dirty();`).join('')}
`;

export const hostCatalogue = common + siteGrant('hybrid_reader') + `
 ${relation('catalogue',`serial bigint NOT NULL DEFAULT 0, hash text, items jsonb NOT NULL DEFAULT '[]',
    checked timestamptz, current_inventory boolean NOT NULL DEFAULT false`)}
 ${relation('chunks','serial bigint, part int, content text NOT NULL',',serial,part')}
 GRANT SELECT,INSERT,UPDATE ON hybrid.catalogue TO hybrid_worker;
 GRANT SELECT,INSERT,DELETE ON hybrid.chunks TO hybrid_worker;
 GRANT INSERT,UPDATE(published) ON hybrid.asset TO hybrid_worker;
 CREATE POLICY public_derivatives ON hybrid.asset AS RESTRICTIVE FOR SELECT TO hybrid_reader
   USING(published AND class IN ('thumbnail','banner'));
 GRANT SELECT ON hybrid.catalogue,hybrid.asset TO hybrid_reader;
 GRANT SELECT(tenant,branch,peer_paused,last_ok) ON hybrid.progress TO hybrid_reader;
`;

export async function migrateCatalogue(pool:Pool,side:'shop'|'host'){
  const role=side==='shop'?'hybrid_editor':'hybrid_reader';
  const {rows}=await pool.query(`SELECT FROM pg_roles WHERE rolname=$1 AND NOT (rolsuper OR rolbypassrls
    OR rolcreaterole OR rolcreatedb OR rolreplication OR pg_has_role(oid,current_user,'MEMBER')
    OR pg_has_role(oid,'hybrid_worker','MEMBER') OR pg_has_role(oid,'hybrid_control','MEMBER'))`,[role]);
  if(!rows.length)throw Error('unsafe catalogue role');
  await install(pool,side,side==='shop'?[queues,revision2,capture,shopCatalogue]:[queues,revision2,hostCatalogue]);
}
