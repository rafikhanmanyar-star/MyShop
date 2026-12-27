import {hybridAmount} from '../shared/hybridAmount.js';
import {acceptDispatch,receiveProof,type Posting} from './dispatch.js';
import type {Pool} from 'pg';
import {check,digest,scoped,type Scope,type Tx} from './store.js';
import {catalogue} from './projection.js';
import {enqueue,type Effect} from './queue.js';
import {open,productIds,quote,selection,time,type Rules} from './quote.js';
import {setTimeout as wait} from 'node:timers/promises';

export type Local=Rules&{staff?:(operation:unknown)=>Promise<unknown>;posting?:Posting;binding:Scope;pool:Pool;warehouse:string;enabled:()=>boolean;authorize?:(user:string)=>Promise<boolean>};
export type Decision='awaiting'|'accepted'|'review'|'cancelled'|'declined'|'expired'|'changed';
export const ttl=600000;
const terminal=['cancelled','declined','expired','changed'];
export const evidence=(body:any)=>digest(JSON.stringify(selection(body)));
export async function identity(c:Tx,s:Scope){
  const [site]=(await c.query('SELECT * FROM hybrid.site WHERE installation=$1 FOR NO KEY UPDATE',[s.installation])).rows;
  check(site?.status==='active'&&!site.review,'recovery');
  return site;
}
export async function record(c:Tx,s:Scope,id:string,version:number,state:string,actor:string,reason?:string){
  await c.query('INSERT INTO hybrid.transitions(tenant,branch,id,version,state,actor,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [s.tenant,s.branch,id,version,state,actor,reason??null]);
}
async function move(c:Tx,s:Scope,row:any,state:Decision,actor:string,reason?:string,expires?:number){
  check(!terminal.includes(row.state),'closed');
  if(terminal.includes(state))await c.query('UPDATE hybrid.holds SET released=clock_timestamp() WHERE id=$1 AND released IS NULL',[row.id]);
  const [saved]=(await c.query(`UPDATE hybrid.orders SET state=$2,reason=$3,version=version+1,
    expires=coalesce($4,expires) WHERE id=$1 AND version=$5 RETURNING id,version,state,reason,expires`,
    [row.id,state,reason??null,expires?new Date(expires):null,row.version])).rows;
  check(saved,'stale');
  await record(c,s,row.id,saved.version,state,actor,reason);
  await enqueue(c,s,'shop',{kind:'outcome',operation:'outcome-'+row.id+'-'+saved.version,
    payload:JSON.stringify({...saved,hash:row.request.hash})});
  return saved;
}
async function lock(c:Tx,s:Scope,rules:Local,row:any){
  const body=selection(row.request.body);
  const ids=productIds(body,rules);
  const [config]=(await c.query(`SELECT warehouse FROM hybrid.publication
    WHERE warehouse=$1 AND EXISTS(SELECT FROM hybrid.warehouses WHERE id=$1)`,[rules.warehouse])).rows;
  // The worker has read-only publication access. The definer function takes the locks.
  if(!config||rules.warehouse!==row.request.warehouse)return 'warehouse';
  const [r]=(await c.query('SELECT hybrid.lock_stock($1,$2) n',[config.warehouse,ids])).rows;
  return r.n===ids.length?null:'stock';
}
async function validate(c:Tx,s:Scope,rules:Local,row:any,accept:boolean){
  const body=selection(row.request.body),ids=productIds(body,rules);
  const site=await identity(c,s);
  const [p]=(await c.query('SELECT peer_paused FROM hybrid.progress')).rows;
  if(!rules.enabled()||site.paused||p?.peer_paused||!open(rules))return 'closed';
  const blocked=await lock(c,s,rules,row);
  if(blocked)return blocked;
  if(accept){
    // Temporarily credit only this order inside a savepoint. No other transaction can see a release.
    await c.query('SAVEPOINT own_hold');
    const released=await c.query('UPDATE hybrid.holds SET released=clock_timestamp() WHERE id=$1 AND released IS NULL RETURNING product,warehouse,quantity',[row.id]);
    check(released.rows.length===row.request.quote.allocation.length&&released.rows.every(h=>
      h.warehouse===rules.warehouse&&row.request.quote.allocation.some((l:any)=>l.id===h.product&&l.base===h.quantity)),'hold mismatch');
  }
  const cards=await catalogue(c,ids);
  if(accept)await c.query('ROLLBACK TO SAVEPOINT own_hold');
  try{
    const q=quote(body,cards,rules);
    const [r]=(await c.query('SELECT $1::jsonb=$2::jsonb ok',[q,row.request.quote])).rows;
    if(!r.ok)return 'reconfirm';
    if(accept&&rules.posting){
      const lines=q.items.flatMap(item=>{
        const deal=rules.offers?.find(d=>'deal-'+d.id===item.id);
        const parts=deal?.components.map(({id,quantity})=>({id,quantity,rate:0,
          unitPrice:Number(cards.find(p=>p.id===id)!.price)}));
        const detail=item.detail??hybridAmount({...item,taxParts:parts??[
          {id:item.id,unitPrice:Number(item.price),quantity:1,rate:0}]},Number(item.qty)).detail!;
        check(detail.reduce((n,l)=>n+l.amount,0)===item.amount,'terms');
        return detail.map(l=>({...l,ratio:cards.find(p=>p.id===l.id)!.ratio}));
      });
      await c.query('UPDATE hybrid.orders SET accepted_lines=$2 WHERE id=$1',[row.id,JSON.stringify(lines)]);
    }
  }catch(e){return e instanceof Error&&e.message==='reconfirm'?'reconfirm':'stock or limit'}
  return null;
}

export function incoming(rules:Local):Effect{
  return async(c,s,event)=>{
    check(event.kind==='intent'&&s.installation===rules.binding.installation&&s.branch===rules.binding.branch&&s.tenant===rules.binding.tenant,'intent');
    const {id,customer,action,request}=JSON.parse(event.payload);
    let [row]=(await c.query('SELECT * FROM hybrid.orders WHERE id=$1 FOR UPDATE',[id])).rows;
    if(action==='dispatch')return receiveProof(c,row,JSON.parse(event.payload));
    if(action==='cancel'){
      if((await c.query("SELECT FROM hybrid.dispatch WHERE id=$1 AND stage NOT IN ('assigned','authorized')",[id])).rowCount)return;
      check(row?.customer===customer,'customer');
      if(terminal.includes(row.state)||row.state==='review')return;
      await move(c,s,row,row.state==='accepted'?'review':'cancelled','customer');
      return;
    }
    check(action==='submit'&&request.body.id===id&&request.hash===evidence(request.body)&&request.installation===s.installation,'request');
    if(row){check(row.customer===customer&&row.request.hash===request.hash,'conflict');return}
    ;[row]=(await c.query(`INSERT INTO hybrid.orders(tenant,branch,id,customer,cart,request,state)
      VALUES($1,$2,$3,$4,$5,$6,'pending') RETURNING *`,[s.tenant,s.branch,id,customer,request.body.cart,request])).rows;
    const reason=await validate(c,s,rules,row,false);
    if(reason){await move(c,s,row,reason==='reconfirm'?'changed':'declined','validation',reason);return}
    for(const line of request.quote.allocation){
      await c.query('INSERT INTO hybrid.holds(tenant,branch,id,product,warehouse,quantity) VALUES($1,$2,$3,$4,$5,$6)',
        [s.tenant,s.branch,id,line.id,rules.warehouse,line.base]);
    }
    await move(c,s,row,'awaiting','validation',undefined,time(rules)+ttl);
  };
}

export async function act(rules:Local,id:string,version:number,action:string,actor:string){
  const s=rules.binding;
  return scoped(rules.pool,s,async c=>{
    await identity(c,s);
    const [row]=(await c.query('SELECT * FROM hybrid.orders WHERE id=$1 FOR UPDATE',[id])).rows;
    check(row&&row.version===version,'stale');
    if(row.state==='review'){
      check(['release','keep'].includes(action),'review required');
      return move(c,s,row,action==='release'?'cancelled':'accepted',actor,'reviewed');
    }
    check(row.state==='awaiting'&&['accept','decline'].includes(action),'action');
    if(+row.expires<=time(rules))return move(c,s,row,'expired','timer');
    if(action==='decline')return move(c,s,row,'declined',actor);
    const error=await validate(c,s,rules,row,true);
    if(+row.expires<=time(rules))return move(c,s,row,'expired','timer');
    check(error!=='warehouse'&&error!=='closed','closed or warehouse unavailable');
    return move(c,s,row,error==='reconfirm'?'changed':error?'declined':'accepted',actor,error??undefined);
  });
}
export async function expire(rules:Local){
  const s=rules.binding;
  return scoped(rules.pool,s,async c=>{
    await identity(c,s);
    const due=await c.query("SELECT * FROM hybrid.orders WHERE state='awaiting' AND expires<=$1 ORDER BY id LIMIT 100 FOR UPDATE",[new Date(time(rules))]);
    for(const row of due.rows)await move(c,s,row,'expired','timer');
    return due.rows.length;
  });
}
export async function expiryLoop(rules:Local,signal:AbortSignal,onError:(error:unknown)=>void,paused?:()=>boolean){
  while(!signal.aborted){
    // uat.29 H-1: no expiry (no stock released) while the shop is paused by a restore
    if(!paused?.())try{await expire(rules)}catch(e){onError(e)}
    await wait(1000,undefined,{signal}).catch(()=>{});
  }
}
export const outcome:Effect=async(c,s,event)=>{
  if(event.kind==='changed')return; // WP03 invalidation is durable in hybrid.effects.
  check(event.kind==='outcome','outcome');
  const {id,hash,version,state,reason,expires}=JSON.parse(event.payload);
  const [row]=(await c.query('SELECT * FROM hybrid.orders WHERE id=$1 FOR UPDATE',[id])).rows;
  const message=JSON.parse(event.payload);
  if(message.action==='dispatch')return acceptDispatch(c,s,row,message);
  check(row?.request.hash===hash&&version===row.version+1&&!terminal.includes(row.state),'outcome sequence');
  const next:Record<string,string[]>={pending:['awaiting','declined','changed'],awaiting:['accepted','changed','declined','cancelled','expired'],
    accepted:['review'],review:['accepted','cancelled']};
  check(next[row.state]?.includes(state),'transition');
  await c.query(`UPDATE hybrid.orders SET state=$2,version=$3,reason=$4,expires=$5,
    requested=CASE WHEN $2 IN ('review','cancelled','changed','expired','declined') OR state='review' THEN false ELSE requested END
    WHERE id=$1`,[id,state,version,reason,expires]);
  await record(c,s,id,version,state,'shop',reason);
};
