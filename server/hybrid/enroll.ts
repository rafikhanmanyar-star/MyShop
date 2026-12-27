import type { Pool } from 'pg';
import {check,exclusive,scoped} from './store.js';
import type {Authority} from './registry.js';
import type {Remote} from './transport.js';
import {getDataEpoch} from '../services/dataEpoch.js';

// Local and hosted ownership are separate checks. Supply the authenticated local owner
// and a machine certificate outside the data backup. No customer or staff tokens cross the wire.
export async function enroll(pool:Pool,env:NodeJS.ProcessEnv,remote:Remote,authorize:Authority,
  grant:{secret:string;generation:number},readEpoch=getDataEpoch){
  return exclusive(pool,env,async signal=>{
    const s=remote.binding,fp=remote.fingerprint;
    const a=await authorize(s,grant.generation===1?'approve':'replace');
    check(a.actor&&a.owner&&a.mode==='bridge'&&a.entitled,'local owner');
    const epoch=readEpoch();
    check(epoch&&epoch!=='unavailable','epoch');
    const existing=await scoped(pool,s,async c=>(await c.query('SELECT * FROM hybrid.site')).rows[0]);
    check(!existing||existing.generation<grant.generation,'local generation');
    const receipt=await remote.send('pair',{secret:grant.secret,epoch},signal);
    check(receipt.generation===grant.generation&&readEpoch()===epoch,'pair mismatch');
    await scoped(pool,s,async c=>{
      const {rowCount}=await c.query(`INSERT INTO hybrid.site(tenant,branch,installation,fingerprint,generation,epoch,status,review)
        VALUES($1,$2,$3,$4,$5,$6,'active',$7)
        ON CONFLICT(tenant) DO UPDATE SET generation=excluded.generation,installation=excluded.installation,
        fingerprint=excluded.fingerprint,epoch=excluded.epoch,status='active',paused=true,review=true
        WHERE hybrid.site.generation<excluded.generation`,
        [s.tenant,s.branch,s.installation,fp,grant.generation,epoch,receipt.review]);
      check(rowCount===1,'stale enrollment');
      await c.query("INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action) VALUES($1,$2,$3,$4,$5,'enroll')",
        [s.tenant,s.branch,s.installation,grant.generation,a.actor]);
    });
  });
}
