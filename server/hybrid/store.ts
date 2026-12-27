import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { parseEdition, parseEditionMode } from '../shared/editionFeatures.js';

export type Scope = { tenant:string; branch:string; installation:string };
export type Tx = Pick<PoolClient,'query'>;
export const digest = (s:string) => createHash('sha256').update(s).digest('hex');
export function check(ok:unknown, reason:string): asserts ok {
  if (!ok) throw new Error(reason);
}
export function scope(s:Scope):Scope {
  const {tenant,branch,installation}=s;
  for(const id of [tenant,branch,installation])
    check(typeof id==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id),'scope');
  return {tenant,branch,installation};
}
export function connectorEnabled(env:NodeJS.ProcessEnv=process.env) {
  const edition=parseEdition(env.MYSHOP_EDITION), mode=parseEditionMode(env.MYSHOP_MODE);
  return env.MYSHOP_HYBRID_ENABLED==='true' &&
    ((edition==='simple' && mode==='simple') || (edition==='network' && mode==='network-main'));
}

export async function scoped<T>(pool:Pool,s:Scope,work:(c:PoolClient)=>Promise<T>, consistentRead=false):Promise<T> {
  scope(s);
  const c=await pool.connect();
  try {
    await c.query(consistentRead?'BEGIN ISOLATION LEVEL REPEATABLE READ':'BEGIN');
    const {rows:[safe]}=await c.query(`SELECT NOT rolsuper AND NOT rolbypassrls AND
      NOT pg_has_role(oid,(SELECT relowner FROM pg_class WHERE oid='hybrid.site'::regclass),'USAGE') ok
      FROM pg_roles WHERE rolname=current_user`);
    check(safe?.ok,'scope requires non-owner role');
    await c.query(`SELECT set_config('bridge.tenant',$1,true),set_config('bridge.branch',$2,true)`,[s.tenant,s.branch]);
    const result=await work(c);
    await c.query('COMMIT');
    return result;
  } catch(e) { await c.query('ROLLBACK'); throw e }
  finally { c.release() }
}

export function policy(table:string) {
  const predicate=`tenant=nullif(current_setting('bridge.tenant',true),'') AND branch=nullif(current_setting('bridge.branch',true),'')`;
  return `ALTER TABLE hybrid.${table} ENABLE ROW LEVEL SECURITY;
    CREATE POLICY bound ON hybrid.${table} USING (${predicate}) WITH CHECK (${predicate});`;
}

// Side schema only. No changes to production migration discovery or existing manifests.
const identity=`
 CREATE TABLE hybrid.site(
  tenant text PRIMARY KEY, branch text NOT NULL, installation text UNIQUE NOT NULL,
  fingerprint text UNIQUE NOT NULL, generation int NOT NULL DEFAULT 1, epoch text,
  status text NOT NULL CHECK(status IN ('pending','active','revoked')),
  challenge text, expires timestamptz, lease uuid, deadline timestamptz,
  fence bigint NOT NULL DEFAULT 0, paused boolean NOT NULL DEFAULT true,
  review boolean NOT NULL DEFAULT false, UNIQUE(tenant,branch));
 CREATE TABLE hybrid.audit(
  tenant text NOT NULL, branch text NOT NULL, installation text NOT NULL, generation int NOT NULL,
  actor text NOT NULL, action text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp());
 ${policy('site')}
 ${policy('audit')}
 GRANT USAGE ON SCHEMA hybrid TO hybrid_control,hybrid_worker;
 GRANT SELECT,INSERT,UPDATE ON hybrid.site TO hybrid_control;
 GRANT SELECT,UPDATE(status,challenge,expires,lease,deadline,fence,epoch,review) ON hybrid.site TO hybrid_worker;
 GRANT INSERT ON hybrid.audit TO hybrid_control,hybrid_worker;
 GRANT SELECT ON hybrid.audit TO hybrid_control;`;

export async function install(pool:Pool,side:'shop'|'host',additional:string[]=[]) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(1215,301)');
    const {rows:[roles]}=await c.query(`SELECT count(*)::int n FROM pg_roles
      WHERE rolname IN ('hybrid_control','hybrid_worker') AND NOT
      (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR pg_has_role(oid,current_user,'MEMBER'))`);
    check(roles.n===2,'unsafe bridge roles');
    await c.query(`CREATE SCHEMA IF NOT EXISTS hybrid;
      REVOKE ALL ON SCHEMA hybrid FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS hybrid.history(version int PRIMARY KEY,side text NOT NULL,sha text NOT NULL)`);
    const plan=[identity,...additional];
    const history=(await c.query('SELECT * FROM hybrid.history ORDER BY version')).rows;
    check(history.every((x,i)=>x.side===side && i<plan.length && x.version===i+1 && x.sha===digest(plan[i])),'migration drift');
    for(let i=history.length;i<plan.length;i++){
      await c.query(plan[i]);
      await c.query('INSERT INTO hybrid.history VALUES($1,$2,$3)',[i+1,side,digest(plan[i])]);
    }
    await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e}
  finally{c.release()}
}

// A dedicated session, independent of the POS pool. Always close it on release.
export async function exclusive<T>(pool:Pool,env:NodeJS.ProcessEnv,run:(signal:AbortSignal)=>Promise<T>) {
  check(connectorEnabled(env),'connector disabled');
  const c=await pool.connect();
  const stop=new AbortController();
  const lost=()=>stop.abort();
  c.on('error',lost);
  c.on('end',lost);
  try{
    check((await c.query('SELECT pg_try_advisory_lock(1215,302) ok')).rows[0].ok,'duplicate connector');
    return await run(stop.signal);
  }finally{
    // Closing a socket is asynchronous. Release the singleton before a fast restart.
    if(!stop.signal.aborted)await c.query('SELECT pg_advisory_unlock(1215,302)').catch(()=>{});
    c.release(true);
  }
}
