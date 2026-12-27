import type {Pool} from 'pg';
import {check,scoped,type Scope,type Tx} from './store.js';
import type {Authority} from './registry.js';

// Control-plane tools for supervised recovery. No business records or cursors are rewritten here.
export async function report(c:Tx){
  const heads=(await c.query(`SELECT DISTINCT ON(direction) direction,rev,hash
    FROM hybrid.events ORDER BY direction,rev DESC`)).rows;
  const [site]=(await c.query('SELECT tenant,branch,installation,generation,epoch,status,review,paused FROM hybrid.site')).rows;
  const [stats]=(await c.query(`SELECT (SELECT count(*) FROM hybrid.pending) queued,
    (SELECT count(*) FROM hybrid.events WHERE direction='out' AND NOT acked) outstanding,
    (SELECT count(*) FROM hybrid.effects) effects`)).rows;
  return {site,heads,stats};
}
export async function clearReviewedHold(pool:Pool,s:Scope,authority:Authority,expected:Awaited<ReturnType<typeof report>>,
  newEpoch:string,reviewReference:string){
  const a=await authority(s,'review');
  check(a.actor&&a.owner&&a.mode==='bridge'&&a.entitled,'owner authorization');
  check(/^[\w-]{1,96}$/.test(reviewReference)&&newEpoch&&newEpoch!=='unavailable','review evidence');
  await scoped(pool,s,async c=>{
    const [row]=(await c.query('SELECT * FROM hybrid.site FOR UPDATE')).rows;
    check(row?.review&&row.installation===s.installation&&row.status==='active','review scope');
    check(JSON.stringify(expected)===JSON.stringify(await report(c)),'stale report');
    await c.query(`UPDATE hybrid.site SET epoch=$1,paused=true,lease=NULL,deadline=NULL,review=false`,[newEpoch]);
    await c.query('INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action) VALUES($1,$2,$3,$4,$5,$6)',
      [s.tenant,s.branch,s.installation,row.generation,a.actor,'review-'+reviewReference]);
  });
}
