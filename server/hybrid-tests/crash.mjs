// Disposable child. Only permit a loopback origin and the per-run test keys.
import {Connector} from '../dist/hybrid/connector.js';
import {Remote} from '../dist/hybrid/transport.js';
import {role,keys,epoch} from './helpers.mjs';
import assert from 'node:assert/strict';
const [origin,id,name,edition,catalogue]=process.argv.slice(2);
assert.match(origin,/^https:\/\/127\.0\.0\.1:\d+$/);
assert.match(name,/^group_a_(simple|network)$/);
const pool=await role(name,'hybrid_worker');
const remote=new Remote(origin,JSON.parse(id),keys(catalogue?(edition==='network'?'c':'b'):'a'));
const send=remote.send.bind(remote);
remote.send=async(op,data)=>{
  const response=await send(op,data);
  if(op==='sync'&&response.packet)process.exit(42);
  return response;
};
await new Connector({pool,remote,catalogue:catalogue?{prepare:(await import('../dist/hybrid/catalogueSync.js')).prepare}:undefined,readEpoch:epoch,env:{MYSHOP_EDITION:edition,MYSHOP_MODE:edition==='network'?'network-main':'simple',MYSHOP_HYBRID_ENABLED:'true'}}).once();
throw Error('No committed response');
