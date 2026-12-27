import {postPending} from './fulfillment.js';
import {expiryLoop,incoming,type Local} from './orders.js';
import type { Pool } from 'pg';
import {setTimeout as wait} from 'node:timers/promises';
import {getDataEpoch} from '../services/dataEpoch.js';
import {check,exclusive,scoped,type Scope,type Tx} from './store.js';
import type {Lease} from './registry.js';
import {Remote} from './transport.js';
import {maxIntentBytes,consistent,consume,flushPending,packet,type Effect} from './queue.js';

export const supported=[2,1] as const;
function negotiate(versions:number[],offer:number[]){
  check(Array.isArray(offer),'protocol');
  const version=supported.find(v=>versions.includes(v)&&offer.includes(v));
  check(version,'no compatible protocol');
  return version;
}
async function fence(c:Tx,s:Scope,reason:string) {
  await c.query('UPDATE hybrid.site SET review=true,deadline=NULL,lease=NULL WHERE tenant=$1',[s.tenant]);
  await c.query(`INSERT INTO hybrid.progress(tenant,branch,reason) VALUES($1,$2,$3)
    ON CONFLICT(tenant,branch) DO UPDATE SET reason=$3`,[s.tenant,s.branch,reason]);
  return {review:true};
}

export interface ShopExtension {
  prepare(c:Tx,s:Scope,peer:any):Promise<unknown>;
  transfer?(request:(body:unknown)=>Promise<any>,reply:any):Promise<void>;
}
export interface HostExtension {
  staff?:(c:Tx,input:any)=>Promise<unknown>;
  orders?:boolean;
  probe(c:Tx):Promise<unknown>;
  after(c:Tx,s:Scope,request:any,site:any):Promise<unknown>;
  media?(c:Tx,s:Scope,data:any):Promise<unknown>;
  apply:Effect;
}

// Registry holds the lease row until this whole exchange commits. No ACK on rollback.
export function exchange(apply?:Effect,versions:number[]=[...supported],extension?:HostExtension){
  return async(c:Tx,s:Scope,request:any,site:any)=>{
    const v=negotiate(versions,request.versions);
    if(request.staff){
      check(v===2&&extension?.staff&&extension.orders&&!site.paused,'staff bridge disabled');
      return {staff:await extension.staff(c,request.staff)};
    }
    if(request.probe)return {v,catalogue:await extension?.probe(c)};
    if(request.media){
      check(extension?.media,'media disabled');
      return extension.media(c,s,request.media);
    }
    const p=request.packet;
    check(p.v===v,'protocol');
    if(!await consistent(c,p))return fence(c,s,'divergent history');
    await consume(c,s,'shop',p,async (tx,binding,change)=>{
      if(change.kind==='catalogue'){
        check(extension&&request.inventory,'unsupported catalogue');
        await extension.apply(tx,binding,change);
      }else {
        check(change.kind!=='outcome'||apply,'order receiver unavailable');
        await apply?.(tx,binding,change);
      }
    });
    const capable=!!extension?.orders&&!!apply&&request.orders===true&&request.taxQuotes===true&&request.intentBytes===maxIntentBytes;
    if(extension?.orders)await c.query('UPDATE hybrid.catalogue SET order_peer=$1',[capable]);
    return {packet:await packet(c,v,site.paused,capable),catalogue:await extension?.after(c,s,request,site)};
  };
}

export interface Options {
  localOrders?:Local;
  onExpiryError?:(error:unknown)=>void;
  catalogue?:ShopExtension;
  pool:Pool; remote:Remote; env:NodeJS.ProcessEnv;
  readEpoch?:()=>string; versions?:number[]; apply?:Effect;
  /** uat.29 H-1: while true (a restore is running, or the last one did not finish) nothing is exchanged or expired. */
  paused?:()=>boolean;
}
export class Connector {
  constructor(private opts:Options){
    const local=opts.localOrders;
    if(local){
      const s=opts.remote.binding;
      check(local.pool===opts.pool&&local.binding.tenant===s.tenant&&local.binding.branch===s.branch&&
        local.binding.installation===s.installation&&!opts.apply&&opts.catalogue,'order connector binding');
      this.opts={...opts,apply:incoming(local)};
    }
  }
  private epoch(){return (this.opts.readEpoch||getDataEpoch)()}
  // Keep staff requests on the same authenticated, generation-fenced channel as sync.
  // Never persist a chat or settings request to the financial retry queue.
  private tail:Promise<void>=Promise.resolve();
  private serialize<T>(fn:()=>Promise<T>){
    const result=this.tail.then(fn);
    this.tail=result.then(()=>{},()=>{});
    return result;
  }
  async staff(input:unknown){
    const signal=AbortSignal.timeout(9000);
    const result:any=await this.serialize(()=>this.tick(signal,input));
    check(result&&Object.hasOwn(result,'staff'),'staff unavailable');
    return result.staff;
  }
  private async tick(signal:AbortSignal,staff?:unknown){
    signal.throwIfAborted();
    // uat.29 H-1: incoming orders and holds wait at the host (durable, acknowledged) until the shop is safe again.
    if(this.opts.paused?.())return 'paused';
    const {pool,remote,apply,versions=[...supported]}=this.opts;
    const s=remote.binding;
    const epoch=this.epoch();
    const run=<T>(fn:(c:Tx)=>Promise<T>)=>scoped(pool,s,fn);
    const site=await run(async c=>{
      const [r]=(await c.query('SELECT * FROM hybrid.site')).rows;
      check(r&&r.status==='active'&&r.installation===s.installation&&r.fingerprint===remote.fingerprint,'local binding');
      if(r.review)return r;
      if(epoch!==r.epoch||epoch==='unavailable')return fence(c,s,'local epoch changed');
      return r;
    });
    if(site.review){
      // A changed database epoch must fence the host as well, even if the first
      // attempt occurred offline. Repeated safety requests are idempotent.
      if(site.epoch!==epoch)await remote.send('hold',{epoch},signal);
      return 'review';
    }
    const lease:Lease & {review?:boolean}=await remote.send('acquire',{epoch},signal);
    try{
      if(lease.review||lease.generation!==site.generation){
        await run(c=>fence(c,s,'host review'));
        return 'review';
      }
      const request=(body:unknown)=>remote.send('sync',{epoch,lease,body},signal);
      if(staff){
        check(this.opts.localOrders?.enabled()&&!site.paused,'inactive');
        return await request({versions,staff});
      }
      const {v,catalogue}=await request({versions,probe:true});
      check(negotiate(versions,[v])===v,'protocol');
      const plugin=this.opts.catalogue;
      if(plugin)check(catalogue,'catalogue capability');
      const outbound=await scoped(pool,s,async c=>{
        await flushPending(c,s);
        const inventory=await plugin?.prepare(c,s,catalogue);
        return {packet:await packet(c,v,site.paused),inventory,taxQuotes:true,intentBytes:maxIntentBytes,orders:!!this.opts.localOrders&&!!apply};
      },!!plugin);
      const reply=await request({versions,...outbound});
      signal.throwIfAborted();
      const result=await run(async c=>{
        // Sales insert FK-backed dirty marks under KEY SHARE while holding stock.
        // Serialize site changes without blocking those marks during order validation.
        const [r]=(await c.query('SELECT * FROM hybrid.site FOR NO KEY UPDATE')).rows;
        check(r&&r.installation===s.installation&&r.generation===lease.generation&&r.status==='active','local binding changed');
        if(r.review||reply.review||epoch!==this.epoch()||!await consistent(c,reply.packet)){
          await fence(c,s,'restore or inconsistent peer');
          return 'review';
        }
        check(reply.packet.v===v,'protocol');
        if(this.opts.localOrders)await c.query('UPDATE hybrid.progress SET peer_paused=$1',[reply.packet.paused]);
        await consume(c,s,'host',reply.packet,apply);
        signal.throwIfAborted();
        return 'synchronized';
      });
      if(result==='synchronized'&&this.opts.localOrders)await postPending(this.opts.localOrders);
      if(result==='synchronized'&&plugin?.transfer&&reply.catalogue?.missing){
        // Business receipts are already durable. Missing media is retried on the next manifest.
        try{await plugin.transfer(body=>request({versions,...body as object}),reply.catalogue)}
        catch{ /* a failed transfer leaves the previous image active */ }
      }
      return result;
    } finally {
      if(!signal.aborted)await remote.send('release',{epoch,lease},signal).catch(()=>{ /* expires independently */ });
    }
  }
  private async attempt(signal:AbortSignal){
    try{return await this.serialize(()=>this.tick(signal))}
    catch(e){
      if(!signal.aborted){
        const {pool,remote}=this.opts;
        const s=remote.binding;
        await scoped(pool,s,async c=>{
          if(e instanceof Error&&e.message==='bridge denied: revoked'){
            await c.query("UPDATE hybrid.site SET status='revoked',review=true WHERE installation=$1 AND fingerprint=$2",
              [s.installation,remote.fingerprint]);
          }
          await c.query(`INSERT INTO hybrid.progress(tenant,branch,failures,retry_at,reason)
            VALUES($1,$2,1,now()+interval '1 second',$3)
            ON CONFLICT(tenant,branch) DO UPDATE SET failures=hybrid.progress.failures+1,
            retry_at=now()+make_interval(secs=>least(300,power(2,least(hybrid.progress.failures,9)))+random()),
            reason=excluded.reason`,[s.tenant,s.branch,
              e instanceof Error&&['business conflict','revision gap','id conflict','protocol','publication mismatch'].includes(e.message)
                ? e.message : 'exchange failed']);
        });
      }
      throw e;
    }
  }
  // Manual attempt can expedite a retry but cannot override a review hold.
  once(){return exclusive(this.opts.pool,this.opts.env,s=>this.attempt(s))}
  async run(stop:AbortSignal){
    const {pool,env,remote}=this.opts;
    return exclusive(pool,env,async lost=>{
      const signal=AbortSignal.any([stop,lost]);
      const timer=new AbortController();
      const expiry=this.opts.localOrders&&expiryLoop(this.opts.localOrders,AbortSignal.any([signal,timer.signal]),
        this.opts.onExpiryError??(()=>console.warn('Order expiration deferred')),this.opts.paused);
      try{while(!signal.aborted){
        const started=performance.now();
        const due=await scoped(pool,remote.binding,async c=>
          !(await c.query('SELECT 1 FROM hybrid.progress WHERE retry_at>now()')).rowCount);
        if(due){
          try{await this.attempt(signal)}
          catch{ /* next attempt uses persisted backoff */ }
        }
        // Drain queued snapshots and order replies promptly without advancing a stale inventory proof.
        const more=due&&this.opts.localOrders&&await scoped(pool,remote.binding,async c=>
          !!(await c.query("SELECT 1 FROM hybrid.events WHERE direction='out' AND NOT acked LIMIT 1")).rowCount);
        await wait(more?100:this.opts.catalogue?Math.max(0,10000-(performance.now()-started)):2000,null,{signal}).catch(()=>{});
      }}finally{timer.abort();await expiry}
    });
  }
}
