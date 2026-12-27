import {allowsDeliveryPin} from './deliveryPin.js';
import {staffOperations} from './staff.js';
import {resolveChannel} from './directory.js';
import {Pool} from 'pg';
import jwt from 'jsonwebtoken';
import {readFileSync} from 'node:fs';
import {check,scope,type Scope} from './store.js';
import {Registry} from './registry.js';
import {hostExtension} from './catalogueSync.js';
import {exchange} from './connector.js';
import {outcome} from './orders.js';
import {gateway} from './transport.js';
import {storefront,type Store} from './storefront.js';
import {PrivateVolume,gatewayRead,receiver} from './media.js';
import {getDatabaseService} from '../services/databaseService.js';
import {runWithTenantContext} from '../services/tenantContext.js';

// Dedicated host process. The reverse proxy forwards /api/store only from the
// mapped customer and rider origins. No platform or POS routers are registered.
export function hosted(config:any){
  check(process.env.MYSHOP_EDITION==='cloud'&&process.env.JWT_SECRET&&config.enabled===true,'host');
  const s=scope(config.binding),volume=new PrivateVolume(config.volume);
  check(/^[a-z0-9-]{1,80}$/.test(config.slug)&&config.tenantId&&config.name&&config.warehouse,'directory');
  const same=(x:Scope)=>x.tenant===s.tenant&&x.branch===s.branch&&x.installation===s.installation;
  {
    const record=resolveChannel(config.tenantId,config.slug)
    check(record.mode==='hybrid'&&record.binding&&same(record.binding)&&record.warehouse===config.warehouse,'directory mismatch')
  }
  const db=(url:string,role:string)=>{
    check(new URL(url).username===role,'role');
    const pool=new Pool({connectionString:url,connectionTimeoutMillis:5000});
    pool.on('error',()=>console.warn('Bridge database connection interrupted'));
    return pool;
  };
  const worker=db(config.worker,'hybrid_worker'),reader=db(config.reader,'hybrid_reader');
  const principal=(rider:boolean)=>async(binding:Scope,token:string)=>{
    try{
      const t:any=jwt.verify(token,process.env.JWT_SECRET!,{algorithms:['HS256']});
      const id=rider?t.riderId:t.customerId,tenantId=config.tenantId;
      if(!same(binding)||t.tenantId!==tenantId||t.type!==(rider?'rider':'mobile_customer')||!t.exp||typeof id!=='string')return null;
      const rows=await runWithTenantContext({tenantId},()=>getDatabaseService().query(rider?
        'SELECT id FROM riders WHERE tenant_id=$1 AND id=$2 AND is_active':
        'SELECT id FROM mobile_customers WHERE tenant_id=$1 AND id=$2 AND NOT is_blocked AND is_verified',[tenantId,id]));
      return rows.length===1?id:null;
    }catch{return null}
  };
  const store:Store={binding:s,name:config.name,online:{mobileLogin:true,pool:worker,warehouse:config.warehouse,
    schedule:config.schedule,offers:config.offers,enabled:async x=>same(x)&&Date.now()<config.entitledUntil,
    allowCheckout:async (net,pin)=>runWithTenantContext({tenantId:config.tenantId},async()=>{
      const [settings]=await getDatabaseService().query(`SELECT m.is_enabled, m.minimum_order_amount, m.delivery_fee, m.free_delivery_above,
          m.max_delivery_radius_km, b.latitude, b.longitude, b.max_delivery_distance_km
        FROM mobile_ordering_settings m
        LEFT JOIN shop_branches b ON b.tenant_id=m.tenant_id AND b.id=$2 AND COALESCE(b.is_active,TRUE)
        WHERE m.tenant_id=$1`,[config.tenantId,s.branch])
      // A fee must never be silently lost when the standalone invoice cannot represent it.
      return !!settings?.is_enabled&&allowsDeliveryPin(settings,pin)&&net>=Math.round(Number(settings.minimum_order_amount)*100)&&
        (Number(settings.delivery_fee)===0||Number(settings.free_delivery_above)>0&&net>=Math.round(Number(settings.free_delivery_above)*100))
    }),
    position:async rider=>runWithTenantContext({tenantId:config.tenantId},async()=>{
      const [r]=await getDatabaseService().query(`SELECT current_latitude lat,current_longitude lng FROM riders
        WHERE tenant_id=$1 AND id=$2 AND is_active AND status IN ('AVAILABLE','BUSY')`,[config.tenantId,rider])
      return r?.lat!=null&&r?.lng!=null&&Number.isFinite(+r.lat)&&Number.isFinite(+r.lng)?{lat:+r.lat,lng:+r.lng}:null
    }),
    contact:async id=>runWithTenantContext({tenantId:config.tenantId},async()=>{
      const db=getDatabaseService()
      const [contact]=await db.query('SELECT name,phone FROM mobile_customers WHERE id=$1 AND tenant_id=$2 AND is_verified AND NOT is_blocked',[id,config.tenantId])
      check(contact,'identity')
      const riders=await db.query("SELECT id,name FROM riders WHERE tenant_id=$1 AND is_active AND status='AVAILABLE' ORDER BY name,id",[config.tenantId])
      return {name:contact.name,phone:contact.phone,riders}
    }),
    authenticate:principal(false),rider:principal(true)}};
  const staff=staffOperations(config.tenantId,config.slug,config.entitledUntil,s,volume);
  const bridge=gateway({cert:readFileSync(config.cert),key:readFileSync(config.key),ca:readFileSync(config.ca)},
    new Registry(worker,async x=>same(x)),exchange(outcome,[2,1],{...hostExtension(receiver(volume)),orders:true,staff}));
  const app=storefront(reader,new Map([[config.slug,store]]),gatewayRead(volume));
  return {app,bridge,staff,close:()=>Promise.all([worker.end(),reader.end()])};
}
