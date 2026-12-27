import {stageBanner,previewBanner,type Volume} from './media.js';
import {check,type Tx,type Scope} from './store.js';
import {appendMessage,currentTripFix} from './courier.js';
import {runWithTenantContext} from '../services/tenantContext.js';
import {getDatabaseService} from '../services/databaseService.js';
import {onlineUsers,todayUsers} from '../services/mobileActivity.js';

// Invoked only by a live, fenced v2 exchange. Never route a caller-supplied URL or tenant.
export function staffOperations(tenantId:string,slug:string,until:number,s:Scope,volume:Volume){
  return async (c:Tx,input:any)=>{
    check(Date.now()<until,'entitlement');
    const {kind,id,assignment,body}=input;
    const prefix='/api/store/'+slug+'/media/';
    if(kind==='image'||kind==='preview'){
      check(input.admin===true,'admin');
      if(kind==='image')return {imageUrl:prefix+await stageBanner(c,s,volume,body)};
      check(typeof body==='string'&&body.startsWith(prefix),'binding');
      return {data:await previewBanner(c,s,volume,body.slice(prefix.length))};
    }
    if(kind==='chat'||kind==='send'){
      const {rows:[row]}=await c.query(`SELECT ticket->'chat' messages FROM hybrid.dispatch
        WHERE id=$1 AND assignment=$2 AND stage IN ('authorized','transit') AND proof IS NULL FOR UPDATE`,[id,assignment]);
      check(row,'inactive assignment');
      if(kind==='send')return appendMessage(c,id,'shop',body);
      return {messages:row.messages??[]};
    }
    return runWithTenantContext({tenantId},async()=>{
      if(kind==='online')return onlineUsers(tenantId);
      if(kind==='today')return todayUsers(tenantId);
      const {getShopService}=await import('../services/shopService.js');
      const shop=getShopService();
      if(kind==='fleet'){
        const {getMobileOrderService}=await import('../services/mobileOrderService.js');
        const {getRiderService}=await import('../services/riderService.js');
        const overview=await getMobileOrderService().getPosRidersOverview(tenantId);
        const active=await c.query("SELECT d.id,d.rider,d.assignment,d.stage,d.ticket->'picked' picked FROM hybrid.dispatch d JOIN hybrid.orders o USING(tenant,branch,id) WHERE o.state='accepted' AND d.stage IN ('assigned','authorized','transit') AND d.proof IS NULL AND d.tenant=$1 AND d.branch=$2",[s.tenant,s.branch]);
        const busy=new Set(active.rows.filter(r=>r.stage!=='assigned').map(r=>r.rider));
        const riders=overview.riders.map(({id,name,status,phone_number,is_active})=>({
          id,name,phone_number,is_active,status:busy.has(id)&&status==='AVAILABLE'?'BUSY':status
        }));
        const count=(state:string)=>riders.filter(r=>r.is_active&&r.status===state).length;
        // Fleet access must not create the default branding row on a cashier's read.
        const [branding]=await getDatabaseService().query('SELECT lat,lng FROM tenant_branding WHERE tenant_id=$1',[tenantId]);
        const saved=await getRiderService().listLiveLocations(tenantId);
        const positions=active.rows.flatMap(d=>{
          const r=saved.find(v=>v.id===d.rider);
          if(d.stage!=='transit'||!r||!['AVAILABLE','BUSY'].includes(r.status)||r.latitude==null||r.longitude==null)return [];
          const fix=currentTripFix(s,d as any,{latitude:r.latitude,longitude:r.longitude});
          return fix?[{id:r.id,status:r.status,latitude:fix.lat,longitude:fix.lng,at:fix.at,assignment:d.assignment,order:d.id}]:[];
        });
        return {riders,stats:{...overview.stats,open_deliveries:active.rowCount,busy:count('BUSY'),available:count('AVAILABLE')},
          positions,
          branding:{lat:branding?.lat,lng:branding?.lng}};
      }
      check(input.admin===true&&(kind==='settings'||kind==='save'),'admin');
      const {getMobileCustomerService}=await import('../services/mobileCustomerService.js');
      const service=getMobileCustomerService(),db=getDatabaseService();
      const [tenant]=await db.query('SELECT company_name FROM tenants WHERE id=$1',[tenantId]);
      // Admin changes affect the bound shop only. Never write tenant identity or SMS credentials.

      if(kind==='save'){
        const {settings,branding}=body;
        check(branding.slug===slug&&!branding.branchId&&typeof settings.is_enabled==='boolean','binding');
        const {minimum_order_amount:min,delivery_fee:fee,free_delivery_above:free,estimated_delivery_minutes:eta}=settings;
        check([min,fee,free].every(v=>v==null||Number.isFinite(+v)&&+v>=0)&&Number.isInteger(+eta)&&+eta>=0,'settings');
        const ids:string[]=[];
        for(const url of [branding.logo_url,...(branding.home_promo_slides??[]).map((x:any)=>x.image_url)]){
          if(typeof url==='string'&&url.startsWith('/api/store/')){
            check(url.startsWith(prefix),'foreign image');
            ids.push(url.slice(prefix.length));
          }
        }
        const assets=await c.query("SELECT id FROM hybrid.asset WHERE class='banner' AND owner_id='branding' AND id=ANY($1::uuid[])",[ids]);
        check(assets.rowCount===new Set(ids).size,'missing image');
        await c.query("UPDATE hybrid.asset SET published=(id=ANY($1::uuid[])) WHERE class='banner' AND owner_id='branding' AND (published OR id=ANY($1::uuid[]))",[ids]);
        await db.transaction(async tx=>{
          const rows=await tx.query(`UPDATE mobile_ordering_settings SET is_enabled=$2,
            minimum_order_amount=$3,delivery_fee=$4,free_delivery_above=$5,estimated_delivery_minutes=$6,updated_at=now()
            WHERE tenant_id=$1 RETURNING tenant_id`,[tenantId,settings.is_enabled,min??0,fee??0,free||null,eta]);
          check(rows.length===1,'missing mobile settings');
          await shop.updateTenantBranding(tenantId,branding,tx);
        });
      }
      const {twilio_auth_token:token,...rest}=await service.getMobileSettings(tenantId);
      return {settings:{...rest,twilio_auth_token_set:!!token},branding:{...await shop.getTenantBranding(tenantId),slug,company_name:tenant.company_name}};
    });
  };
}
