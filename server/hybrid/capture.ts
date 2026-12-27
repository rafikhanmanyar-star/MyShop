import type {Pool} from 'pg';
import {check,type Scope,scope,policy} from './store.js';

// Installed by the shop database owner after explicit enrollment only. The trigger
// appends a tiny independent invalidation intent. No remote connection or pricing data.
export const capture=`
 CREATE TABLE hybrid.mapping(
  tenant text NOT NULL,branch text NOT NULL,local_tenant text UNIQUE NOT NULL,local_branch text NOT NULL,
  PRIMARY KEY(tenant,branch),FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 ${policy('mapping')}
 CREATE FUNCTION hybrid.capture_sale() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog AS $$
 BEGIN
   INSERT INTO hybrid.pending(tenant,branch)
    SELECT m.tenant,m.branch FROM hybrid.mapping m
    WHERE m.local_tenant=NEW.tenant_id AND (
      NEW.branch_id=m.local_branch OR (NEW.branch_id IS NULL AND
      (EXISTS (SELECT 1 FROM public.shop_terminals t WHERE t.tenant_id=NEW.tenant_id
       AND t.id=NEW.terminal_id AND t.branch_id=m.local_branch)
       OR (NEW.terminal_id IS NULL AND 1=(SELECT count(*) FROM public.shop_branches b WHERE b.tenant_id=NEW.tenant_id)))));
   RETURN NEW;
 END $$;
 REVOKE ALL ON FUNCTION hybrid.capture_sale() FROM PUBLIC;
 CREATE TRIGGER bridge_invalidate AFTER INSERT ON public.shop_sales
   FOR EACH ROW EXECUTE FUNCTION hybrid.capture_sale();`;

export async function mapLocalBranch(owner:Pool,s:Scope,tenant:string,branch:string){
  scope(s);
  const r=await owner.query(`INSERT INTO hybrid.mapping(tenant,branch,local_tenant,local_branch)
    SELECT site.tenant,site.branch,b.tenant_id,b.id FROM hybrid.site site CROSS JOIN public.shop_branches b
    WHERE site.tenant=$1 AND site.branch=$2 AND site.installation=$3 AND site.status='active'
      AND b.tenant_id=$4 AND b.id=$5`,[s.tenant,s.branch,s.installation,tenant,branch]);
  check(r.rowCount===1,'branch mapping');
}
