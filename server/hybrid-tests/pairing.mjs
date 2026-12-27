import assert from 'node:assert/strict';
import {certs,keys,database,role,shutdown,A,B,owner,listen,enabled,epoch} from './helpers.mjs';
import {install,scoped,exclusive,connectorEnabled} from '../dist/hybrid/store.js';
import {Remote} from '../dist/hybrid/transport.js';
import {Control} from '../dist/hybrid/registry.js';
import {enroll} from '../dist/hybrid/enroll.js';

certs();
let api;
try{
  const root=await database('group_a_host');
  for(const name of ['hybrid_control','hybrid_worker']){
    assert.match(process.env.PGPASSWORD,/^[0-9a-f]{32}$/);
    await root.query("CREATE ROLE "+name+" LOGIN NOBYPASSRLS PASSWORD '"+process.env.PGPASSWORD+"'");
  }
  await install(root,'host');await install(root,'host');
  await assert.rejects(install(root,'shop'),/migration drift/);
  const local=await database('group_a_simple');
  await install(local,'shop');
  const admin=await role('group_a_host','hybrid_control');
  const worker=await role('group_a_host','hybrid_worker');
  const client=await role('group_a_simple','hybrid_control');
  const control=new Control(admin,owner);
  const service=await listen(worker);
  api=service.api;
  const {remote}=service,a=remote(A,'a'),b=remote(B,'b');
  assert.throws(()=>new Remote('http://127.0.0.1',A,keys('a')),/HTTPS/);
  assert.equal(connectorEnabled({}),false);
  assert.ok(connectorEnabled(enabled));
  assert.ok(connectorEnabled({...enabled,MYSHOP_EDITION:'network',MYSHOP_MODE:'network-main'}));
  for(const mode of ['network-terminal','bad',undefined,'cloud'])
    await assert.rejects(exclusive(client,{...enabled,MYSHOP_EDITION:'network',MYSHOP_MODE:mode},async()=>{}),/disabled/);
  await exclusive(client,enabled,async()=>assert.rejects(exclusive(client,enabled,async()=>{}),/duplicate/));
  for(const fail of [{owner:false},{mode:'native'},{entitled:false}]){
    const denied=new Control(admin,async s=>({...await owner(s),...fail}));
    await assert.rejects(denied.approve(A,a.fingerprint),/authorization/);
  }
  console.log('PASS default off, native isolation, counter exclusion, local lock, owner and entitlement gates');
  const grant=await control.approve(A,a.fingerprint);
  await assert.rejects(control.approve({...A,installation:'competitor'},b.fingerprint),/already/);
  await assert.rejects(enroll(client,enabled,a,async()=>({owner:false}),grant,epoch),/local owner/);
  await assert.rejects(remote(A,'b').send('pair',{...grant,epoch:epoch()}),/denied/);
  await enroll(client,enabled,a,owner,grant,epoch);
  await assert.rejects(a.send('pair',{...grant,epoch:epoch()}),/denied/);
  const other=await control.approve(B,b.fingerprint);
  await b.send('pair',{...other,epoch:epoch()});
  assert.equal((await worker.query('SELECT * FROM hybrid.site')).rowCount,0);
  await scoped(worker,A,async c=>{
    assert.equal((await c.query('SELECT * FROM hybrid.site')).rowCount,1);
    assert.equal((await c.query("UPDATE hybrid.site SET review=true WHERE tenant='B'")).rowCount,0);
  });
  await assert.rejects(scoped(worker,A,c=>c.query("UPDATE hybrid.site SET fingerprint='x'")),/permission/);
  const args={epoch:epoch()};
  for(const wrong of [remote(B,'a'),remote({...A,branch:'other'},'a'),remote({...A,installation:'copy'},'a')])
    await assert.rejects(wrong.send('acquire',args),/denied/);
  console.log('PASS one-time mTLS pairing, two tenant RLS and copied identity refused');
  const first=await a.send('acquire',args);
  await assert.rejects(a.send('acquire',args),/denied/);
  await root.query("UPDATE hybrid.site SET deadline=now()-interval '1 second' WHERE tenant='A'");
  const next=await a.send('acquire',args);
  assert.ok(+next.fence>+first.fence);
  await assert.rejects(a.send('renew',{...args,lease:first}),/denied/);
  await assert.rejects(a.send('renew',{epoch:'old',lease:first}),/denied/);
  await assert.rejects(a.send('hold',{epoch:'old'}),/denied/);
  assert.equal((await a.send('renew',{...args,lease:next})).review,false);
  await control.change(A,'revoke',1);
  await assert.rejects(a.send('renew',{...args,lease:next}),/denied/);
  const C={...A,installation:'replacement'},r=remote(C,'c');
  const g=await control.approve(C,r.fingerprint,1);
  await enroll(client,enabled,r,owner,g,epoch);
  await assert.rejects(a.send('acquire',args),/denied/);
  const replaced=await r.send('acquire',args);
  assert.ok(replaced.review&&replaced.paused&&replaced.generation===2);
  await assert.rejects(control.change(C,'resume',2),/recovery/);
  assert.deepEqual(await b.send('acquire',{epoch:'restored'}),{review:true});
  assert.ok((await b.send('acquire',args)).review);
  console.log('PASS lease contention, takeover and stale rejection, revocation, replacement and restore fence');
}finally{api?.close();await shutdown()}
