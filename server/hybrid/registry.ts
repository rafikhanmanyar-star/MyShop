import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {check,digest,scope,scoped,type Scope,type Tx} from './store.js';

export type Lease={token:string; fence:string; generation:number};
export type Action='approve'|'replace'|'revoke'|'pause'|'resume'|'review';
export type Authority=(s:Scope,action:Action)=>Promise<{
  actor:string; owner:boolean; mode:'native'|'bridge'; entitled:boolean
}>;

async function log(c:Tx,s:Scope,generation:number,actor:string,action:string) {
  await c.query('INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action) VALUES($1,$2,$3,$4,$5,$6)',
    [s.tenant,s.branch,s.installation,generation,actor,action]);
}
async function current(c:Tx,s:Scope) {
  const {rows:[r]}=await c.query(`SELECT *,expires>clock_timestamp() valid,deadline>clock_timestamp() live
    FROM hybrid.site WHERE tenant=$1 AND branch=$2 FOR UPDATE`,[s.tenant,s.branch]);
  return r;
}

// Trusted control-plane dependency. No actor, entitlement or shop mode comes from HTTPS input.
export class Control {
  constructor(private pool:Pool,private authorize:Authority){}
  private async owner(s:Scope,action:Action) {
    const a=await this.authorize(scope(s),action);
    check(a.actor && a.owner && a.mode==='bridge' && (a.entitled || ['pause','revoke'].includes(action)),'owner authorization');
    return a.actor;
  }
  async approve(s:Scope,fingerprint:string,replaceGeneration?:number) {
    const action=replaceGeneration===undefined?'approve':'replace';
    const actor=await this.owner(s,action);
    check(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint),'certificate');
    return scoped(this.pool,s,async c=>{
      const old=await current(c,s);
      const secret=randomBytes(32).toString('hex');
      const args=[s.tenant,s.branch,s.installation,fingerprint,digest(secret)];
      if(action==='replace'){
        check(old && old.generation===replaceGeneration && old.fingerprint!==fingerprint && old.installation!==s.installation,'replacement');
        await c.query(`UPDATE hybrid.site SET installation=$3,fingerprint=$4,challenge=$5,
          status='pending',expires=clock_timestamp()+interval '5 minutes',epoch=NULL,lease=NULL,
          deadline=NULL,generation=generation+1,paused=true,review=true WHERE tenant=$1 AND branch=$2`,args);
      }else{
        check(!old,'already registered');
        await c.query(`INSERT INTO hybrid.site(tenant,branch,installation,fingerprint,challenge,status,expires)
          VALUES($1,$2,$3,$4,$5,'pending',clock_timestamp()+interval '5 minutes')`,args);
      }
      const generation=(old?.generation||0)+1;
      await log(c,s,generation,actor,action);
      return {secret,generation};
    });
  }
  async change(s:Scope,action:'revoke'|'pause'|'resume',generation:number) {
    const actor=await this.owner(s,action);
    return scoped(this.pool,s,async c=>{
      const r=await current(c,s);
      check(r && r.installation===s.installation && r.generation===generation,'stale control');
      if(action==='revoke')await c.query(`UPDATE hybrid.site SET status='revoked',paused=true,challenge=NULL,lease=NULL,deadline=NULL WHERE tenant=$1`,[s.tenant]);
      else {
        check(action==='pause'||(r.status==='active'&&!r.review),'recovery required');
        await c.query('UPDATE hybrid.site SET paused=$1 WHERE tenant=$2',[action==='pause',s.tenant]);
      }
      await log(c,s,generation,actor,action);
    });
  }
}

export class Registry {
  constructor(private pool:Pool,private allowed:(s:Scope)=>Promise<boolean>){}
  async request(s:Scope,fp:string,op:string,data:any,
    exchange?:(c:Tx,s:Scope,body:any,site:any)=>Promise<unknown>) {
    s=scope(s);
    check(await this.allowed(s),'service unavailable');
    return scoped(this.pool,s,async c=>{
      const r=await current(c,s);
      check(r && r.installation===s.installation && r.fingerprint===fp,'identity');
      if(op==='pair'){
        check(r.status==='pending'&&r.valid&&digest(data.secret)===r.challenge,'challenge');
        check(typeof data.epoch==='string'&&data.epoch.length>0&&data.epoch.length<=128&&data.epoch!=='unavailable','epoch');
        await c.query("UPDATE hybrid.site SET status='active',challenge=NULL,expires=NULL,epoch=$1 WHERE tenant=$2",[data.epoch,s.tenant]);
        await log(c,s,r.generation,s.installation,'pair');
        return {generation:r.generation,review:r.review};
      }
      check(r.status==='active','revoked');
      // A stale writer cannot place a newer worker on hold by submitting an old epoch.
      const lease=data.lease as Lease;
      const owns=lease && r.live && r.lease===lease.token && r.generation===lease.generation && r.fence===lease.fence;
      if(op!=='acquire'&&op!=='hold')check(owns,'stale lease');
      else check(!r.live,'lease held');
      if(data.epoch!==r.epoch||op==='hold'){
        await c.query('UPDATE hybrid.site SET review=true,deadline=NULL,lease=NULL WHERE tenant=$1',[s.tenant]);
        return {review:true};
      }
      if(op==='acquire'){
        const token=randomUUID();
        const {rows:[next]}=await c.query(`UPDATE hybrid.site SET lease=$1,fence=fence+1,
          deadline=clock_timestamp()+interval '30 seconds' WHERE tenant=$2 RETURNING fence`,[token,s.tenant]);
        return {token,fence:next.fence,generation:r.generation,review:r.review,paused:r.paused};
      }
      if(op==='release'){
        await c.query('UPDATE hybrid.site SET deadline=NULL,lease=NULL WHERE tenant=$1',[s.tenant]);
        return {released:true};
      }
      if(op==='renew'){
        await c.query("UPDATE hybrid.site SET deadline=clock_timestamp()+interval '30 seconds' WHERE tenant=$1",[s.tenant]);
        return {paused:r.paused,review:r.review};
      }
      check(op==='sync'&&exchange&&!r.review,'recovery required');
      return exchange(c,s,data.body,r);
    });
  }
}
