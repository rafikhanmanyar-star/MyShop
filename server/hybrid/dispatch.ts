import {courierRoutes} from './courier.js';
import {randomInt,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import type {Router,RequestHandler} from 'express';
import {check,scoped,type Scope,type Tx} from './store.js';
import {identifier} from './quote.js';
import {enqueue} from './queue.js';
import type {Store} from './storefront.js';

export type Posting={pos:Pool;tenant:string;branch:string;cashCode:string;differenceCode:string;epoch:()=>string};
export const money=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<1e15;

// Compare original epoch milliseconds. No pickup grace, clock rewriting or limit on offline delay.
// The PC ran 38–92 ms ahead of the bridge in UAT. Allow up to 0.5 s of positive skew,
// never adding the bridge and local tolerances together.
export const DELIVERY_SKEW_MS=500;
export function withinReceipt(occurred:number,received:number){
  return Number.isSafeInteger(occurred)&&occurred>0&&Number.isSafeInteger(received)&&received>0&&
    occurred-received<=DELIVERY_SKEW_MS;
}
export function followsPickup(ticket:any,report:any){
  return Number.isSafeInteger(ticket?.picked)&&ticket.picked>0&&
    withinReceipt(report?.occurred,report?.received)&&ticket.picked<=report.occurred;
}
export function canPostEvidence(ticket:any,report:any,now:number){
  return followsPickup(ticket,report)&&Number.isSafeInteger(now)&&
    Math.max(report.occurred,report.received)-now<=DELIVERY_SKEW_MS;
}

async function publishReport(c:Tx,s:Scope,d:any,report:any){
  const {id,assignment,rider}=d;
  const message={action:'dispatch',id,assignment,rider};
  const verified=report.result==='failed'||report.verified===true;
  if(verified){
    await c.query('UPDATE hybrid.dispatch SET proof=$2,unverified=NULL,pin=NULL,updated=now() WHERE id=$1',[id,report]);
  }else{
    await c.query('UPDATE hybrid.dispatch SET unverified=$2,updated=now() WHERE id=$1',[id,report]);
  }
  await enqueue(c,s,'host',{kind:'intent',operation:verified?'dispatch-'+assignment+'-'+report.result:'unverified-'+assignment,
    payload:JSON.stringify({...message,...(verified?{proof:report}:{unverified:report})})});
}

// Host mirror only. No cost, till or local staff identity crosses the bridge.
export async function acceptDispatch(c:Tx,s:Scope,row:any,m:any){
  check(row?.request.hash===m.hash&&row.state==='accepted'&&identifier(m.assignment),'dispatch');
  if(m.handed!==undefined){
    check(money(m.handed)&&m.handed>0,'cash total');
    const cash=await c.query(`UPDATE hybrid.dispatch SET ticket=jsonb_set(ticket,'{handed}',to_jsonb($3::bigint)),updated=now()
      WHERE id=$1 AND assignment=$2 AND stage IN ('invoiced','failed','inspected')
        AND COALESCE((ticket->>'handed')::bigint,0)<=$3 AND (proof->>'collected')::bigint>=$3`,[row.id,m.assignment,m.handed]);
    check(cash.rowCount,'cash mirror');
    return;
  }
  if(m.stage==='assigned'){
    if(m.replaces){
      const revised=await c.query(`UPDATE hybrid.dispatch SET assignment=$3,rider=$4,pin=$5,ticket='{}',updated=now()
        WHERE id=$1 AND assignment=$2 AND stage='assigned' AND ticket ? 'rejected'`,
        [row.id,m.replaces,m.assignment,m.rider,String(randomInt(10000000,100000000))]);
      check(revised.rowCount,'reassignment');
      return;
    }
    await c.query(`INSERT INTO hybrid.dispatch(tenant,branch,id,assignment,rider,stage,pin)
      VALUES($1,$2,$3,$4,$5,'assigned',$6)`,[s.tenant,s.branch,row.id,m.assignment,m.rider,String(randomInt(10000000,100000000))]);
    return;
  }
  const result=await c.query(`UPDATE hybrid.dispatch SET stage=$3,ticket=ticket || $4::jsonb,updated=now()
    WHERE id=$1 AND assignment=$2 AND ((stage='authorized' AND $3='transit') OR
    (stage='transit' AND $3 IN ('failed','invoiced')) OR (stage='failed' AND $3='inspected')) RETURNING *`,
    [row.id,m.assignment,m.stage,m.ticket]);
  check(result.rowCount,'dispatch sequence');
  const [d]=result.rows;
  if(d.stage==='transit'&&d.unverified){
    // The rider may have reconnected before the shop. Resolve in the pickup transaction.
    // Buffered evidence received before the shop timestamp cannot establish physical handover.
    if(followsPickup(d.ticket,d.unverified)&&d.ticket.picked<=d.unverified.received)await publishReport(c,s,d,d.unverified);
    else{
      await c.query(`INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action)
        SELECT tenant,branch,installation,generation,$1,$2 FROM hybrid.site WHERE installation=$3`,
        [d.rider,'before pickup '+JSON.stringify({id:d.id,assignment:d.assignment,picked:d.ticket.picked,
            report:{event:d.unverified.event,collected:d.unverified.collected,occurred:d.unverified.occurred,received:d.unverified.received}}),s.installation]);
      await c.query('UPDATE hybrid.dispatch SET unverified=NULL WHERE id=$1',[d.id]);
    }
  }
  await c.query('UPDATE hybrid.orders SET requested=false WHERE id=$1',[row.id]);
}

export async function receiveProof(c:Tx,row:any,m:any){
  if(row?.state==='cancelled')return;
  const [d]=(await c.query('SELECT * FROM hybrid.dispatch WHERE id=$1 FOR UPDATE',[m.id])).rows;
  check(d&&d.assignment===m.assignment&&d.rider===m.rider,'assignment');
  if(m.rejected===true){
    check(d.stage==='assigned','already authorized');
    await c.query("UPDATE hybrid.orders SET reason='Rider declined' WHERE id=$1",[m.id]);
    return;
  }
  if(m.stage==='authorized'){
    check(d.stage==='assigned','authorization');
    await c.query("UPDATE hybrid.dispatch SET stage='authorized',updated=now() WHERE id=$1",[m.id]);
    return;
  }
  if(m.progress){
    check(['onWay','arrived'].includes(m.progress)&&Number.isSafeInteger(m.at)&&m.at>0,'progress');
    // The authenticated inbox effect is the record. The connector has no ticket write grant.
    return;
  }
  // An out-of-order peer event stays in the immutable inbox, never in the pickup guard.
  if(d.stage!=='transit'||!followsPickup(d.ticket,m.unverified??m.proof))return;
  if(m.unverified){
    check(money(m.unverified.collected)&&!d.proof,'pending evidence');
    await c.query('UPDATE hybrid.dispatch SET unverified=$2,updated=now() WHERE id=$1',[m.id,m.unverified]);
    return;
  }
  check(!d.proof&&money(m.proof.collected)&&
    ['delivered','failed'].includes(m.proof.result),'evidence');
  await c.query('UPDATE hybrid.dispatch SET proof=$2,unverified=NULL,updated=clock_timestamp() WHERE id=$1',[m.id,m.proof]);
}

export function riderRoutes(api:Router,directory:ReadonlyMap<string,Store>){
  const handle:RequestHandler=async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try{
      const store=directory.get(String(req.params.slug)),o=store?.online;
      if(!store||!o?.rider)return void res.sendStatus(404);
      const s=store.binding;
      const key=req.get('authorization')?.match(/^Bearer ([A-Za-z0-9._-]{20,2048})$/)?.[1];
      const rider=key&&await o.rider(s,key);
      if(!rider)return void res.sendStatus(401);
      const reply=await scoped(o.pool,s,async c=>{
        check((await c.query("SELECT FROM hybrid.site WHERE installation=$1 AND status='active' AND NOT review FOR NO KEY UPDATE",[s.installation])).rowCount,'inactive');
        if(req.method==='GET'){
          const {rows}=await c.query(`SELECT id,assignment,stage,ticket->>'challan' challan,
             request->'pinLocation' pin_location, created,hybrid.dispatch.updated, ticket->'picked' picked, ticket->'handed' handed,
             ticket->'acceptedAt' accepted_ms,ticket->'onWay' on_way,ticket->'arrived' arrived,proof->'occurred' occurred,
             request->'contact'->>'name' customer_name, request->'contact'->>'phone' customer_phone,
             request->'quote'->'subtotal' due,request->'quote'->'items' items,
             request->>'destination' destination,proof IS NOT NULL pending, proof->'collected' collected,
             unverified IS NOT NULL AS awaiting_code
             FROM hybrid.orders JOIN hybrid.dispatch USING(tenant,branch,id)
             WHERE rider=$1 AND state='accepted' AND NOT (ticket ? 'rejected')
               AND ($2 OR stage IN ('assigned','authorized','transit')) ORDER BY created DESC,id`,[rider,req.query.history==='1']);
          return {orders:rows};
        }
        const id=req.params.id,{assignment,action,event,collected,occurred,pin,reason}=req.body;
        check(identifier(id)&&identifier(assignment)&&identifier(event),'event');
        const [d]=(await c.query(`SELECT d.* FROM hybrid.dispatch d JOIN hybrid.orders o USING(tenant,branch,id)
          WHERE id=$1 AND assignment=$2 AND rider=$3 AND o.state='accepted' FOR UPDATE OF d`,[id,assignment,rider])).rows;
        check(d,'rider');
        const message:any={action:'dispatch',id,assignment,rider};
        if(action==='reject'){
          check(d.stage==='assigned','already accepted');
          if(d.ticket?.rejected)return {confirmed:true};
          message.rejected=true;
          await c.query("UPDATE hybrid.dispatch SET ticket=jsonb_build_object('rejected',true),pin=NULL,updated=now() WHERE id=$1",[id]);
        }else if(action==='on-the-way'||action==='arrived'){
          check(d.stage==='transit'&&!d.proof&&(!d.ticket.arrived||action==='arrived'),'pickup required');
          const field=action==='arrived'?'arrived':'onWay';
          check(field==='onWay'||d.ticket.onWay,'start trip first');
          if(!d.ticket[field]){
            const at=Date.now();
            await c.query('UPDATE hybrid.dispatch SET ticket=$2,updated=now() WHERE id=$1',[id,{...d.ticket,[field]:at}]);
            await enqueue(c,s,'host',{kind:'intent',operation:'dispatch-'+assignment+'-'+field,payload:JSON.stringify({...message,progress:field,at})});
          }
          return {confirmed:true};
        }else if(action==='authorize'){
          check(!d.ticket.rejected,'rejected');
          if(d.stage!=='assigned')return {confirmed:true};
          message.stage='authorized';
          message.acceptedAt=Date.now();
          await c.query("UPDATE hybrid.dispatch SET stage='authorized',ticket=ticket||$2::jsonb,updated=now() WHERE id=$1",[id,{acceptedAt:message.acceptedAt}]);
        }else{
          check(['delivered','failed'].includes(action)&&money(collected)&&Number.isSafeInteger(occurred)&&occurred>0,'explicit COD');
          // Persist only allowlisted timing metadata, never the supplied code, reason or request.
          const received=d.unverified?.received??Date.now();
          const rejectTiming=async(kind:'beforePickup'|'clockReview')=>{
            const detail={kind,id,assignment,event,occurred,received,picked:d.ticket?.picked??null,delta:occurred-received};
            await c.query(`INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action)
              SELECT tenant,branch,installation,generation,$1,$2 FROM hybrid.site WHERE installation=$3`,
              [rider,'dispatch timing '+JSON.stringify(detail),s.installation]);
            return kind==='beforePickup'?{beforePickup:true}:{clockReview:true};
          };
          if(d.ticket?.picked>occurred)return rejectTiming('beforePickup');
          if(d.proof){
            check(d.proof.event===event&&d.proof.collected===collected&&d.proof.result===action&&d.proof.occurred===occurred,'conflict');
            return {confirmed:true};
          }
          check(['authorized','transit'].includes(d.stage),'pickup');
          check(action!=='failed'||typeof reason==='string'&&reason.trim()&&reason.length<=256,'failure reason');
          if(d.unverified)check(d.unverified.event===event&&d.unverified.collected===collected&&
            d.unverified.occurred===occurred&&(d.unverified.result??'delivered')===action&&
            (action!=='failed'||reason===d.unverified.reason),'conflicting evidence');
          if(!withinReceipt(occurred,received))return rejectTiming('clockReview');
          const verified=action==='delivered'&&!!d.pin&&d.attempts<5&&d.pin===pin;
          const report={event,collected,occurred,received,result:action,
            ...(verified&&d.unverified?{codeAcceptedAt:Date.now()}:{}),
            ...(action==='failed'?{reason}:{verified})};
          if(d.stage==='authorized'){
            // Persist once, without consuming a PIN or sending an intent before the challan arrives.
            if(!d.unverified)await c.query('UPDATE hybrid.dispatch SET unverified=$2 WHERE id=$1',[id,report]);
            return {waitingForPickup:true};
          }
          check(followsPickup(d.ticket,report),'pickup time');
          if(!d.unverified||verified)await publishReport(c,s,d,report);
          if(action==='delivered'&&!verified){
            if(d.attempts<5)await c.query('UPDATE hybrid.dispatch SET attempts=attempts+1 WHERE id=$1',[id]);
            return {pending:true};
          }
          return {confirmed:true};
        }
        await enqueue(c,s,'host',{kind:'intent',operation:'dispatch-'+assignment+'-'+action,payload:JSON.stringify(message)});
        return {confirmed:true};
      });
      if('waitingForPickup' in reply)return void res.status(202).json(reply);
      if('beforePickup' in reply||'clockReview' in reply)return void res.status(409).json(reply);
      res.status('pending' in reply?422:200).json(reply);
    }catch{res.status(409).json({error:'Check assignment, evidence and cash before retrying.'})}
  };
  courierRoutes(api,directory);
  api.get('/:slug/dispatch',handle);
  api.post('/:slug/dispatch/:id',handle);
}
