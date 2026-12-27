// Private operator entry point. No HTTP control route. The independently
// managed tenant directory, owner session and bridge role must all agree.
import {Pool} from 'pg';
import {readFileSync,writeFileSync} from 'node:fs';
import {check,scope} from '../hybrid/store.js';
import {Control} from '../hybrid/registry.js';
import {runWithTenantContext} from '../services/tenantContext.js';
import {getDatabaseService} from '../services/databaseService.js';

async function control(){
  const config=JSON.parse(readFileSync(process.env.MYSHOP_CONTROL_CONFIG!,'utf8'));
  check(process.env.MYSHOP_EDITION==='cloud'&&config.mode==='bridge'&&config.tenantId&&config.ownerId,'directory');
  const s=scope(config.binding);
  const {action,generation,fingerprint,ownerToken}=JSON.parse(readFileSync(0,'utf8'));
  check(typeof ownerToken==='string'&&ownerToken&&['approve','replace','revoke','pause','resume'].includes(action),'owner');
  check(new URL(config.control).username==='hybrid_control','control');
  const pool=new Pool({connectionString:config.control,connectionTimeoutMillis:5000});
  const db=getDatabaseService();
  const admin=new Control(pool,async()=>{
    const owner=await runWithTenantContext({tenantId:config.tenantId},()=>db.query(
      `SELECT u.id FROM users u JOIN user_sessions a ON u.id=a.user_id AND u.tenant_id=a.tenant_id
       WHERE u.tenant_id=$1 AND u.id=$2 AND u.is_active AND u.role='admin' AND a.token=$3 AND a.expires_at>now()`,
      [config.tenantId,config.ownerId,ownerToken]));
    check(owner.length===1,'owner session required');
    return {actor:owner[0].id,owner:true,mode:'bridge',entitled:Date.now()<config.entitledUntil};
  });
  try{
    if(action==='approve'||action==='replace'){
      check(action==='approve'||Number.isInteger(generation)&&generation>0,'generation');
      const grant=await admin.approve(s,fingerprint,action==='replace'?generation:undefined);
      // Transfer once through the private channel. Never print a challenge.
      writeFileSync(config.grantFile,JSON.stringify(grant),{flag:'wx',mode:0o600});
    }else await admin.change(s,action,generation);
  }finally{await pool.end();await db.close()}
}
control().catch(()=>{console.error('Control action incomplete. Verify registration, owner and generation.');process.exitCode=1});
