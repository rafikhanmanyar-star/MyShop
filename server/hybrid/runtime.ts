import {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {check,connectorEnabled,scope,scoped} from './store.js';
import {Connector} from './connector.js';
import {Remote} from './transport.js';
import {PrivateVolume,localPreview,localUpload,sender} from './media.js';
import {getDataEpoch} from '../services/dataEpoch.js';
import {maintenance,restoreIncomplete} from '../services/backupService.js';
import {enroll} from './enroll.js';
import {mapLocalBranch} from './capture.js';
import {migrateOrders} from './orderSchema.js';
import {Control,type Authority} from './registry.js';
import {COA} from '../constants/accountCodes.js';
import type {Local} from './orders.js';

export function credentials(file:string){
  // Windows CurrentUser DPAPI, under the same identity as the installed API.
  // Neither the pairing secret nor the key is a command-line argument.
  const command="Add-Type -AssemblyName System.Security; [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::In.ReadToEnd()),$null,'CurrentUser')))";
  const encoded=execFileSync(join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:8000,input:readFileSync(file),encoding:'utf8'});
  return JSON.parse(Buffer.from(encoded,'base64').toString('utf8'));
}

export function orderOperatorAccess(ids:unknown){
  const operators=new Set<string>(Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(id))?ids:[]);
  return async(user:string)=>operators.has(user);
}

export function localRuntime(config:any,env=process.env){
  check(connectorEnabled(env)&&config.device===env.MYSHOP_HYBRID_DEVICE&&config.device&&config.enabled===true,'device');
  const s=scope(config.binding),url=new URL(env.DATABASE_URL!);
  check(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!url.search,'local database');
  const db=(user:string,password:string)=>{
    check(password&&typeof password==='string','credential');
    const local=new URL(url);
    local.username=user;local.password=password;
    const pool=new Pool({connectionString:local.href,max:5,connectionTimeoutMillis:4000});
    pool.on('error',()=>console.warn('Hybrid connection interrupted'));
    return pool;
  };
  const keys={key:Buffer.from(config.key),cert:Buffer.from(config.cert),ca:Buffer.from(config.ca)};
  const remote=new Remote(config.origin,s,keys);
  const {tenant,branch,warehouse,cashCode,differenceCode}=config;
  check(tenant&&branch&&warehouse&&config.schedule?.zone&&config.schedule.weekly,'shop mapping');
  check(cashCode!==differenceCode&&[cashCode,differenceCode].every(v=>typeof v==='string'&&v.length&&
    !Object.values<string>(COA).includes(v)),'approved custody and discrepancy accounts');
  const worker=db('hybrid_worker',config.worker),editor=db('hybrid_editor',config.editor);
  const pos=db(decodeURIComponent(url.username),decodeURIComponent(url.password));
  const v=new PrivateVolume(resolve('hybrid-media'));
  // Optional operator IDs provisioned with this installation's protected binding.
  // The staff router independently checks the signed session, role, branch and device.
  const orders:Local={binding:s,pool:worker,warehouse,schedule:config.schedule,offers:config.offers,
    authorize:orderOperatorAccess(config.orderOperators),
    enabled:()=>Date.now()<config.entitledUntil,posting:{pos,tenant,branch,cashCode,differenceCode,epoch:getDataEpoch}};
  // uat.29 H-1: the connector writes orders and holds itself, outside /api: it pauses while a restore runs or after one that did not finish.
  const connector=new Connector({env,remote,pool:worker,localOrders:orders,catalogue:sender(worker,s,v),
    paused:()=>maintenance.active||restoreIncomplete()!==null});
  orders.staff=input=>connector.staff(input);
  return {orders,publication:{binding:s,editor,upload:localUpload(v),thumbnail:localPreview(v)},
    async register(grant:{generation:number;secret:string},ownerToken:string,controlPassword:string){
      // Provisioning only. Never retain the administrator session in the connector.
      const control=db('hybrid_control',controlPassword);
      const authority:Authority=async()=>{
        const [owner]=(await pos.query(`SELECT u.id FROM users u JOIN user_sessions a ON u.id=a.user_id AND u.tenant_id=a.tenant_id
          WHERE u.tenant_id=$1 AND u.is_active AND u.role='admin' AND a.token=$2 AND a.expires_at>now()`,[tenant,ownerToken])).rows;
        check(owner&&orders.enabled(),'active local owner session required');
        return {actor:owner.id,owner:true,mode:'bridge',entitled:true};
      };
      try{
        await authority(s,'approve');
        await migrateOrders(pos,'shop');
        const [mapping]=(await pos.query('SELECT * FROM hybrid.mapping WHERE tenant=$1',[s.tenant])).rows;
        check(!mapping||mapping.local_tenant===tenant&&mapping.local_branch===branch&&mapping.branch===s.branch,'mapping');
        await enroll(control,env,remote,authority,grant);
        if(!mapping)await mapLocalBranch(pos,s,tenant,branch);
        if(grant.generation===1)await new Control(control,authority).change(s,'resume',1);
      }finally{await control.end()}
    },
    async supervise(stop:AbortSignal){
      while(!stop.aborted){
        try{
          await scoped(worker,s,async c=>{
            const match=await c.query('SELECT FROM hybrid.mapping WHERE local_tenant=$1 AND local_branch=$2',[tenant,branch]);
            check(match.rowCount===1,'mapping');
          });
          await connector.run(stop);
        }catch{if(!stop.aborted)console.warn('Hybrid bridge unavailable. Physical checkout remains active.')}
        if(!stop.aborted)await wait(5000,undefined,{signal:stop}).catch(()=>{});
      }
    },
    close:()=>Promise.all([pos.end(),editor.end(),worker.end()])
  };
}

export function installed(){
  if(!connectorEnabled())return;
  try{return localRuntime(credentials(resolve('config/hybrid.dpapi')))}
  catch{console.warn('Hybrid configuration unavailable. Check the installed identity and protected credentials.');return}
}
