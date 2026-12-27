import {randomUUID} from 'node:crypto';
import type {Router,RequestHandler} from 'express';
import type {Store} from './storefront.js';
import {check,scoped,type Scope} from './store.js';
import {identifier} from './quote.js';
import {getDrivingDurationSeconds} from '../services/googleDirectionsEtaService.js';

const ref=(id:string)=>'H-'+id.slice(0,8).toUpperCase();
// Messages belong to this hosted assignment. They never enter the connector or the POS ticket.
// Memory only. Binding and active assignment must still match when a sample is read.
const samples=new Map<string,{lat:number;lng:number;at:number;trips:string[]}>();
const gpsKey=(s:Scope,rider:string)=>JSON.stringify([s.tenant,s.branch,s.installation,rider]);
export function currentTripFix(s:Scope,trip:{rider:string;assignment:string;id:string;picked:number},saved:{latitude:number;longitude:number},now=Date.now()){
  const f=samples.get(gpsKey(s,trip.rider));
  if(!f||!f.trips.includes(trip.id+'/'+trip.assignment)||!trip.picked||f.at<Number(trip.picked)||now<f.at||now-f.at>=60000||
    !Number.isFinite(saved.latitude)||!Number.isFinite(saved.longitude)||
    Math.abs(saved.latitude-f.lat)>=0.00001||Math.abs(saved.longitude-f.lng)>=0.00001)return null;
  return {lat:f.lat,lng:f.lng,at:f.at};
}
export function courierRoutes(api:Router,directory:ReadonlyMap<string,Store>){
  const route=(actor:'customer'|'rider',kind:'sample'|'chat'|'threads'|'position'|'eta'|'route'):RequestHandler=>async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try{
      const store=directory.get(String(req.params.slug)),o=store?.online;
      if(!store||!o?.rider)return void res.sendStatus(404);
      const s=store.binding,key=req.get('authorization')?.match(/^Bearer ([A-Za-z0-9._-]{20,2048})$/)?.[1];
      const user=key&&await (actor==='customer'?o.authenticate:o.rider)(s,key);
      if(!user)return void res.sendStatus(401);
      const sampleKey=(rider:string)=>gpsKey(s,rider);
      if(kind==='sample'){
        const {lat,lng,at}=req.body,now=Date.now();
        check(actor==='rider'&&Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180
          && Number.isSafeInteger(at)&&at<=now+500&&at>now-60000,'GPS');
        for(const [k,f] of samples)if(now-f.at>=60000)samples.delete(k);
        const trips=await scoped(o.pool,s,async c=>(await c.query(`SELECT d.id,d.assignment FROM hybrid.dispatch d
          JOIN hybrid.orders o USING(tenant,branch,id) WHERE d.rider=$1 AND d.stage='transit' AND d.proof IS NULL
          AND o.state='accepted' AND d.tenant=$2 AND d.branch=$3 AND (d.ticket->>'picked')::bigint<=$4`,
          [user,s.tenant,s.branch,at])).rows.map(r=>r.id+'/'+r.assignment));
        if((samples.get(sampleKey(user))?.at??0)<at)samples.set(sampleKey(user),{lat,lng,at:Math.min(at,now),trips});
        return void res.json({accepted:true});
      }
      const id=req.params.id;
      if(kind!=='threads'&&kind!=='route')check(identifier(id),'order');
      const rows=await scoped(o.pool,s,async c=>{
        check((await c.query("SELECT FROM hybrid.site WHERE installation=$1 AND status='active' AND NOT review",[s.installation])).rowCount,'inactive');
        const {rows}=await c.query(`SELECT d.id,d.rider,d.stage,d.assignment,d.ticket->'picked' picked,d.ticket->'chat' messages,
            d.ticket->'onWay' departed,d.ticket->'arrived' arrived,
            o.request->'pinLocation' pin, o.request->>'destination' delivery_address,
            o.request->'contact'->>'name' customer_name, o.request->'quote'->'subtotal' due
          FROM hybrid.orders o JOIN hybrid.dispatch d USING(tenant,branch,id)
          WHERE o.state='accepted' AND d.stage IN ('authorized','transit') AND d.proof IS NULL
           AND CASE WHEN $1='customer' THEN o.customer=$2 ELSE d.rider=$2 END
           AND ($3::uuid IS NULL OR d.id=$3)
          ORDER BY d.updated DESC FOR UPDATE OF d`,[actor,user,id??null]);
        if(id)check(rows.length===1,'assignment');
        if(req.method==='POST'){
          const body=req.body.body;
          check(kind==='chat'&&typeof body==='string'&&body.trim()&&body.length<=2000,'message');
          const message=await appendMessage(c,String(id),actor,body);
          return [message];
        }
        return rows;
      });
      if(req.method==='POST')return void res.json(rows[0]);
      if(kind==='threads')return void res.json({threads:rows.map(r=>{
        const last=r.messages?.at(-1);
        return {order_id:r.id,order_number:ref(r.id),customer_name:r.customer_name,
          delivery_status:r.stage!=='transit'?'ASSIGNED':r.arrived?'ARRIVED':r.departed?'ON_THE_WAY':'PICKED',last_message:last?.body,
          last_message_at:last?.created_at,last_sender_role:last?.sender_role};
      })});
      const [r]=rows;
      if(kind==='chat')return void res.json({messages:r.messages??[]});
      if(kind!=='route')check(r.stage==='transit','pickup required');
      const saved=await o.position?.(kind==='route'?user:r.rider);
      const sample=samples.get(sampleKey(kind==='route'?user:r.rider));
      const age=sample?Date.now()-sample.at:Infinity;
      const valid=kind==='route'
        ? sample&&saved&&age>=0&&age<60000&&Math.abs(saved.lat-sample.lat)<0.00001&&Math.abs(saved.lng-sample.lng)<0.00001
        : saved&&currentTripFix(s,r,{latitude:saved.lat,longitude:saved.lng});
      const pos=valid?saved:null;
      if(kind==='route'){
        check(pos,'Enable GPS');
        const {getRiderRouteOptimizationService}=await import('../services/riderRouteOptimizationService.js');
        const active=rows.slice(0,20).map(j=>({order_id:j.id,order_number:ref(j.id),customer_name:j.customer_name,
          delivery_address:j.delivery_address,delivery_lat:j.pin?.[0],delivery_lng:j.pin?.[1],grand_total:j.due/100,
          delivery_status:j.stage==='transit'?'PICKED':'ASSIGNED'}));
        return void res.json(await getRiderRouteOptimizationService().optimizeStops(active,pos!.lat,pos!.lng));
      }
      if(kind==='position')return void res.json({gps_age_ms:pos?age:null,rider_latitude:pos?.lat??null,rider_longitude:pos?.lng??null});
      const seconds=pos&&r.pin?await getDrivingDurationSeconds(pos.lat,pos.lng,r.pin[0],r.pin[1]):null;
      res.json({eta_minutes:seconds==null?null:Math.round(seconds/60)});
    }catch{res.status(409).json({error:'Check the active assignment and connection.'})}
  };
  for(const who of ['customer','rider'] as const){
    const prefix='/:slug/'+who;
    api.get(prefix+'/threads',route(who,'threads'));
    api.get(prefix+'/chat/:id',route(who,'chat'));
    api.post(prefix+'/chat/:id',route(who,'chat'));
  }
  api.post('/:slug/rider/position',route('rider','sample'));
  api.get('/:slug/customer/position/:id',route('customer','position'));
  api.get('/:slug/customer/eta/:id',route('customer','eta'));
  api.get('/:slug/rider/route',route('rider','route'));
}

export async function appendMessage(c:import('./store.js').Tx,id:string,actor:'shop'|'customer'|'rider',body:string){
  check(typeof body==='string'&&body.trim()&&body.length<=2000,'message');
  const message={id:randomUUID(),body:body.trim(),created_at:new Date().toISOString(),sender_role:actor};
  await c.query(`UPDATE hybrid.dispatch SET ticket=jsonb_set(ticket,'{chat}',
    COALESCE(ticket->'chat','[]'::jsonb) || jsonb_build_array($2::jsonb)),updated=now() WHERE id=$1`,[id,message]);
  return message;
}
