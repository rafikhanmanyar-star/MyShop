import pg from 'pg';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {gateway,Remote} from '../dist/hybrid/transport.js';
import {Control,Registry} from '../dist/hybrid/registry.js';
const env=process.env,dir=env.GA_TLS_DIR;
assert.equal(env.PGHOST,'127.0.0.1');
assert.equal(env.PGUSER,'proof_root');
assert.equal(env.GA_TEST_DB,'group_a_host');
assert.match(dir,/myshop-hybrid-synth-[a-f0-9]{32}$/);
assert.equal(resolve(env.PROOF_DATA_DIR),join(dir,'db'));
assert.ok(+env.PGPORT>=52000 && +env.PGPORT<63900);

export function certs(){
  const cli=(...args)=>execFileSync(env.GA_OPENSSL,args,{cwd:dir,stdio:'pipe',windowsHide:true});
  cli('req','-new','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
    '-subj','/CN=Disposable','-days','1','-keyout','ca.key','-out','ca.crt','-addext','basicConstraints=critical,CA:TRUE');
  for(const id of ['host','a','b','c',...(env.WP5_REPLACEMENT==='1'?['d','e']:[])]){
    cli('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-subj','/CN='+id,'-keyout',id+'.key','-out',id+'.csr');
    writeFileSync(join(dir,'ext'),id==='host'?'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth':'extendedKeyUsage=clientAuth');
    cli('x509','-req','-in',id+'.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-days','1','-extfile','ext','-out',id+'.crt');
  }
}
export const keys=id=>({key:readFileSync(join(dir,id+'.key')),cert:readFileSync(join(dir,id+'.crt')),ca:readFileSync(join(dir,'ca.crt'))});
const pools=[];
export async function database(name){
  assert.match(name,/^group_a_(simple|network|host|copy|restore|old|simplebackup|networkbackup|simplemedia|networkmedia)$/);
  const pool=new pg.Pool({database:name,host:'127.0.0.1',ssl:false});
  pools.push(pool);
  assert.equal(resolve((await pool.query("SHOW data_directory")).rows[0].data_directory),resolve(dir,'db'));
  return pool;
}
export async function role(database,user){
  const pool=new pg.Pool({database,user,host:'127.0.0.1',ssl:false});
  pools.push(pool);
  const r=(await pool.query('SELECT current_user u,rolbypassrls b,rolsuper s FROM pg_roles WHERE rolname=current_user')).rows[0];
  assert.deepEqual(r,{u:user,b:false,s:false});
  return pool;
}
export const shutdown=async()=>Promise.all(pools.filter(p=>!p.ended).map(p=>p.end()));
export const A={tenant:'A',branch:'primary',installation:'I-A'},B={tenant:'B',branch:'other',installation:'I-B'};
export const owner=async s=>({actor:'owner-'+s.tenant,owner:true,mode:'bridge',entitled:true});
export const enabled={MYSHOP_EDITION:'simple',MYSHOP_MODE:'simple',MYSHOP_HYBRID_ENABLED:'true'};
export const epoch=()=> 'original';
export async function listen(host,exchange,allowed=async()=>true){
  const api=gateway(keys('host'),new Registry(host,allowed),exchange);
  api.listen(0,'127.0.0.1');
  await once(api,'listening');
  const origin='https://127.0.0.1:'+api.address().port;
  return {api,origin,remote:(s,id)=>new Remote(origin,s,keys(id))};
}
