import {riderRoutes} from './dispatch.js';
import {fulfill} from './fulfillment.js';
import type {Pool} from 'pg';
import type {Router,RequestHandler} from 'express';
import {editionRouter} from '../api/editionRouter.js';
import {checkRole} from '../middleware/roleMiddleware.js';
import {check,connectorEnabled,scoped,type Scope} from './store.js';
import {act,evidence,expire,identity,record,type Local} from './orders.js';
import {identifier,open,selection,time,quote,type Rules} from './quote.js';
import {enqueue,maxIntentBytes} from './queue.js';
import {readiness} from './catalogueSync.js';
import type {Store} from './storefront.js';
import {EDITION} from '../config/edition.js';

export type Online=Rules&{allowCheckout?:(net:number,pin:readonly number[]|null)=>Promise<boolean>;position?:(rider:string)=>Promise<{lat:number;lng:number}|null>;contact?:(customer:string)=>Promise<{name:string;phone:string;riders:{id:string;name:string}[]}>;mobileLogin?:boolean;rider?:(s:Scope,token:string)=>Promise<string|null>;pool:Pool;warehouse:string;authenticate:(s:Scope,token:string)=>Promise<string|null>;
  enabled:(s:Scope)=>Promise<boolean>};
export async function admission(row:any,s:Scope,o:Online){
  return !!row.order_peer&&readiness(row,time(o)).inventoryCurrent&&open(o)&&await o.enabled(s);
}
export function customerRoutes(api:Router,directory:ReadonlyMap<string,Store>){
  if([...directory.values()].some(x=>x.online?.rider))riderRoutes(api,directory);
  const route=(action:string):RequestHandler=>async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try{
      const store=directory.get(String(req.params.slug)),o=store?.online;
      if(!store||!o)return void res.sendStatus(404);
      const s=store.binding;
      const token=req.get('authorization')?.match(/^Bearer ([A-Za-z0-9._-]{20,2048})$/)?.[1];
      const customer=token&&await o.authenticate(s,token);
      if(!customer||!/^[\w-]{1,96}$/.test(customer))return void res.sendStatus(401);
      if(action==='session')return void res.json({customer,delivery:!!o.rider});
      if(action!=='list'&&!['1','2'].includes(req.get('x-hybrid-version')??''))return void res.sendStatus(426);
      const result=await scoped(o.pool,s,async c=>{
        if(action==='invoice'){
          check(identifier(req.params.id),'order');
          // An immutable projection of an existing POS outcome. No intent, new document or counter update.
          const [doc]=(await c.query(`SELECT o.id,d.ticket->>'invoice' AS invoice,
            d.ticket->>'businessDate' AS day,d.ticket->>'challan' AS challan,
            d.ticket->'tax' AS tax,d.ticket->'discount' AS discount,d.ticket->'collected' AS collected,
            o.request->'quote'->'items' AS items,o.request->'quote'->'subtotal' AS total
            FROM hybrid.orders o JOIN hybrid.dispatch d USING(tenant,branch,id)
            JOIN hybrid.site i USING(tenant,branch)
            WHERE o.id=$1 AND o.customer=$2 AND i.installation=$3 AND i.status='active' AND NOT i.review
            AND o.state='accepted' AND d.stage='invoiced' AND d.ticket->>'invoice'='HI-'||d.assignment::text
            AND d.ticket ? 'sale'`,[req.params.id,customer,s.installation])).rows;
          check(doc,'invoice unavailable');
          return doc;
        }
        if(action==='list'){
          const site=await c.query("SELECT FROM hybrid.site WHERE installation=$1 AND status='active'",[s.installation]);
          check(site.rowCount,'shop');
          const orders=(await c.query(`SELECT id,version,state,reason,expires,requested,cart,created,
            (SELECT jsonb_build_object('stage',stage,'ticket',ticket-'chat'-'handed',
              'failure',CASE WHEN stage IN ('failed','inspected') AND proof->>'result'='failed'
                AND split_part(proof->>'reason',' · ',1)='Customer unreachable' THEN 'unreachable' END,
              'pin',CASE WHEN orders.state='accepted' AND stage IN ('authorized','transit') THEN pin END)
             FROM hybrid.dispatch d WHERE d.id=orders.id AND NOT (ticket ? 'rejected')) dispatch,
            request->'pinLocation' pin_location, request->>'destination' destination,request->'body'->>'replaces' replaces,request->'quote'->'items' items,request->'quote'->'subtotal' subtotal
            FROM hybrid.orders WHERE customer=$1 ORDER BY created DESC`,[customer])).rows;
          return {orders,customer,zone:o.schedule.zone};
        }
        const site=await identity(c,s);
        const id=action==='submit'?req.body.id:req.params.id;
        check(identifier(id),'order');
        const [prior]=(await c.query('SELECT * FROM hybrid.orders WHERE id=$1 FOR UPDATE',[id])).rows;
        if(action==='cancel'){
          check(prior?.customer===customer,'customer');
          check(!(await c.query("SELECT FROM hybrid.dispatch WHERE id=$1 AND (proof IS NOT NULL OR stage NOT IN ('assigned','authorized'))",[id])).rowCount,'pickup');
          if(!prior.requested&&['pending','awaiting','accepted'].includes(prior.state)){
            await enqueue(c,s,'host',{kind:'intent',operation:'cancel-'+id+'-'+prior.version,
              payload:JSON.stringify({action,id,customer})});
            await c.query('UPDATE hybrid.orders SET requested=true WHERE id=$1',[id]);
          }
          return {id};
        }
        const body=selection(req.body),hash=evidence(body);
        if(prior){
          check(prior.customer===customer&&prior.request.hash===hash,'conflict');
          return {id,state:prior.state,version:prior.version};
        }
        // identity() already holds the tenant site row until commit. Keep the unique
        // key as a second line of defence and the original, ID-bound transport hash.
        const [same]=(await c.query('SELECT * FROM hybrid.orders WHERE customer=$1 AND cart=$2 FOR UPDATE',
          [customer,body.cart])).rows;
        if(same){
          check(evidence({...body,id:same.id})===same.request.hash,'conflict');
          return {id:same.id,state:same.state,version:same.version};
        }
        const [info]=(await c.query(`SELECT * FROM hybrid.catalogue JOIN hybrid.progress USING(tenant,branch)`)).rows;
        check(info&&await admission({...info,...site},s,o),'unavailable');
        const destination=o.rider?req.get('x-delivery-destination'):undefined;
        if(o.rider)check(destination&&destination.length<=1024&&decodeURIComponent(destination).trim().length>=5,'destination');
        const rawLocation=req.get('x-delivery-location')
        const pinLocation=rawLocation?JSON.parse(rawLocation):null
        if(rawLocation)check(Array.isArray(pinLocation)&&pinLocation.length===2&&pinLocation.every(Number.isFinite)&&
          Math.abs(pinLocation[0])<=90&&Math.abs(pinLocation[1])<=180,'location')
        const contact=await o.contact?.(customer)
        const request={body,hash,...(pinLocation?{pinLocation}:{}),...(contact?{contact}:{}),...(destination?{destination:decodeURIComponent(destination)}:{}),warehouse:o.warehouse,installation:s.installation,quote:quote(body,info.items,o)};
        if(o.allowCheckout){
          const net=request.quote.items.reduce((total,l)=>total+l.amount-(l.tax??0),0)
          check(await o.allowCheckout(net,pinLocation),'checkout terms')
        }
        if(req.get('x-hybrid-version')!=='2'&&request.quote.items.some(l=>l.detail||
          l.amount!==Math.round(Math.round(Number(l.price)*100)*Math.round(Number(l.qty)*100)/100)))
          throw new Error('upgrade');
        if(body.replaces){
          // The site lock serializes revision creation. Keep the immutable parent in
          // the hashed selection and refuse siblings, substitutions and quantity edits.
          const [parent]=(await c.query(`SELECT request FROM hybrid.orders
            WHERE id=$1::uuid AND customer=$2 AND state='changed'
            AND NOT EXISTS(SELECT FROM hybrid.orders WHERE request->'body'->>'replaces'=$1::text)`,
            [body.replaces,customer])).rows;
          const original=parent?.request.quote.items;
          check(original&&original.length===request.quote.items.length&&request.quote.items.every((l,i)=>{
            const prior=original[i];
            return prior.id===l.id&&prior.qty===l.qty&&prior.unit===l.unit&&prior.ratio===l.ratio;
          }),'conflict');
        }
        const payload=JSON.stringify({action,id,customer,request});
        check(Buffer.byteLength(payload)<=maxIntentBytes,'order size');
        await c.query(`INSERT INTO hybrid.orders(tenant,branch,id,customer,cart,request,state) VALUES($1,$2,$3,$4,$5,$6,'pending')`,
          [s.tenant,s.branch,id,customer,body.cart,request]);
        await record(c,s,id,0,'pending','customer');
        await enqueue(c,s,'host',{kind:'intent',operation:'submit-'+id,payload});
        return {id,state:'pending'};
      });
      res.status(action==='list'||action==='invoice'?200:202).json(result);
    }catch(e){
      const message=e instanceof Error?e.message:'';
      if(message==='upgrade')return void res.sendStatus(426);
      if(message==='line limit'||message==='order size'){
        res.status(message==='line limit'?422:413).json({reason:message});return;
      }
      const reason=['unavailable','reconfirm','stock or limit','increment','conflict','unsupported terms','order size'].includes(message)?message:'request refused';
      res.status(409).json({reason});
    }
  };
  api.get('/:slug/session',route('session'));
  api.get('/:slug/orders',route('list'));
  api.get('/:slug/orders/:id/invoice',route('invoice'));
  api.post('/:slug/orders',route('submit'));
  api.post('/:slug/orders/:id/cancel',route('cancel'));
}
export function staffRouter(o:Local){
  const api=editionRouter('shop/hybrid-orders');
  const handle=(write:boolean)=>async(req:any,res:any)=>{
    res.set('Cache-Control','no-store');
    try{
      const s=o.binding;
      check(connectorEnabled()&&(EDITION!=='network'||req.device),'device');
      const mapping=await scoped(o.pool,s,async c=>{
        const [r]=(await c.query(`SELECT m.local_branch,p.warehouse,w.id FROM hybrid.mapping m JOIN hybrid.site i USING(tenant,branch)
          LEFT JOIN hybrid.publication p USING(tenant,branch) LEFT JOIN hybrid.warehouses w ON w.id=p.warehouse
          WHERE i.installation=$1 AND m.local_tenant=$2 AND ($3::text IS NULL OR m.local_branch=$3)`,
          [s.installation,req.tenantId,req.branchId])).rows;
        return r;
      });
      if(!mapping||!(req.userRole==='admin'||await o.authorize?.(req.userId)))return res.sendStatus(403);
      if(write&&req.params.id==='operations'){
        const {kind,id,body,assignment}=req.body;
        if(!o.staff||!o.enabled()||!o.posting||mapping.id!==o.warehouse||
          req.tenantId!==o.posting.tenant||mapping.local_branch!==o.posting.branch)return res.sendStatus(403);
        if(['settings','save','image','preview'].includes(kind)&&req.userRole!=='admin')return res.sendStatus(403);
        if(!['fleet','online','today','settings','save','image','preview','chat','send'].includes(kind))return res.sendStatus(403);
        if(kind==='chat'||kind==='send'){
          const valid=await scoped(o.pool,s,async c=>c.query(`SELECT FROM hybrid.dispatch WHERE id=$1 AND assignment=$2
            AND stage IN ('authorized','transit') AND proof IS NULL`,[id,assignment]));
          if(valid.rowCount!==1)return res.sendStatus(403);
        }
        return res.json(await o.staff({kind,id,body,assignment,admin:req.userRole==='admin'}));
      }
      if(write&&o.posting&&['assign','pickup','inspect','cash'].includes(req.body.action)){
        check(req.tenantId===o.posting.tenant&&mapping.local_branch===o.posting.branch,'scope');
        return res.json(await fulfill(o,String(req.params.id),req.body,req.userId,req.userRole));
      }
      if(write)return res.json(await act(o,String(req.params.id),req.body.version,req.body.action,req.userId));
      if(req.query.count==='1'){
        const pending=await scoped(o.pool,s,async c=>(await c.query(
          "SELECT count(*)::int n FROM hybrid.orders WHERE state IN ('awaiting','review')")).rows[0].n);
        return res.json({pending});
      }
      await expire(o);
      const rows=await scoped(o.pool,s,async c=>(await c.query(`SELECT id,state,reason,version,expires,created,
        dense_rank() OVER (ORDER BY customer)::int buyer,
        (SELECT jsonb_agg(jsonb_build_object('state',x.state,'at',x.at,'actor',
          CASE WHEN x.actor IN ('validation','customer','timer') THEN x.actor ELSE 'staff' END) ORDER BY x.version)
          FROM hybrid.transitions x WHERE x.id=orders.id) transitions,
        request->>'destination' destination,request->'pinLocation' pin,request->'contact' contact,
        (SELECT jsonb_build_object('stage',stage,'assignment',assignment,'rider',rider,'ticket',ticket || jsonb_strip_nulls(jsonb_build_object(
            'acceptedAt',(SELECT (e.payload#>>'{}')::jsonb->'acceptedAt' FROM hybrid.effects e
              WHERE e.tenant=d.tenant AND e.branch=d.branch AND e.kind='intent' AND e.operation='dispatch-'||d.assignment::text||'-authorize'),
            'onWay',(SELECT (e.payload#>>'{}')::jsonb->'at' FROM hybrid.effects e
              WHERE e.tenant=d.tenant AND e.branch=d.branch AND e.kind='intent' AND e.operation='dispatch-'||d.assignment::text||'-onWay'),
            'arrived',(SELECT (e.payload#>>'{}')::jsonb->'at' FROM hybrid.effects e
              WHERE e.tenant=d.tenant AND e.branch=d.branch AND e.kind='intent' AND e.operation='dispatch-'||d.assignment::text||'-arrived')
          )),'proof',proof,'unverified',unverified,
          'lots',(SELECT jsonb_agg(jsonb_build_object('lot',lot,'product',product,'batch',batch,'quantity',quantity,'inspection',inspection))
            FROM hybrid.custody l WHERE l.id=orders.id)) FROM hybrid.dispatch d WHERE d.id=orders.id) dispatch,
        request->'body'->>'replaces' replaces,request->'quote'->'items' items,request->'quote'->'subtotal' subtotal FROM hybrid.orders
        ORDER BY (state IN ('awaiting','review')) DESC,created DESC`)).rows);
      // Only the authorized POS pool can read receipts. Do not grant the sync worker access.
      const paid=rows.filter(r=>r.dispatch?.ticket?.handed>0);
      const p=o.posting;
      if(p&&paid.length){
        check(req.tenantId===p.tenant&&mapping.local_branch===p.branch,'receipt scope');
        const client=await p.pos.connect();
        try{
          await client.query('BEGIN READ ONLY');
          await client.query("SELECT set_config('bridge.tenant',$1,true),set_config('bridge.branch',$2,true)",[s.tenant,s.branch]);
          const result=await client.query(`SELECT r.id,sum(r.amount) total,
              jsonb_agg(jsonb_build_object('amount',r.amount,'at',r.received) ORDER BY r.received) receipts
            FROM hybrid.receipts r JOIN hybrid.mapping m USING(tenant,branch)
            WHERE r.tenant=$1 AND r.branch=$2 AND r.tenant_id=$3 AND m.local_tenant=$3 AND m.local_branch=$4
              AND r.id=ANY($5::uuid[]) GROUP BY r.id`,[s.tenant,s.branch,p.tenant,p.branch,paid.map(r=>r.id)]);
          await client.query('COMMIT');
          const byId=new Map(result.rows.map(r=>[r.id,r]));
          for(const row of paid){
            const summary=byId.get(row.id);
            // A concurrent handover belongs to the next snapshot.
            if(summary&&Number(summary.total)===row.dispatch.ticket.handed)row.receipts=summary.receipts;
          }
        }catch(error){await client.query('ROLLBACK');throw error}
        finally{client.release()}
      }
      return res.json({orders:rows,fulfillment:!!o.posting,now:time(o),warning:mapping.id!==o.warehouse?'Verify the designated warehouse before accepting orders.':null});
    }catch{res.status(409).json({error:'Refresh the order. Check hours, pause, warehouse and recovery status.'})}
  };
  api.get('/',checkRole(['admin','pos_cashier']),handle(false));
  api.post('/:id',checkRole(['admin','pos_cashier']),handle(true));
  return api;
}
