// Run with the installed bundled node in the shop data directory under the
// installer identity. Pairing material is ephemeral and supplied via stdin.
import {readFileSync,renameSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parse} from 'dotenv';
import {credentials,localRuntime} from '../hybrid/runtime.js';
import {check} from '../hybrid/store.js';

async function register(){
  const runtime=JSON.parse(readFileSync('config/runtime.json','utf8'));
  const env=parse(readFileSync('config/.env'));
  check(['simple','network-main'].includes(runtime.mode)&&runtime.deviceId&&env.DB_APP_PASSWORD&&Number.isInteger(runtime.pgPort),'installed database PC');
  const file=resolve('config/hybrid.dpapi');
  const staged=file+'.new';
  const {grant,ownerToken,controlPassword,protectedConfig}=JSON.parse(readFileSync(0,'utf8'));
  check(ownerToken&&grant?.secret&&controlPassword&&typeof protectedConfig==='string','pairing proof');
  writeFileSync(staged,protectedConfig,{flag:'wx'});
  const config=credentials(staged);
  const agent=localRuntime(config,{MYSHOP_EDITION:runtime.edition,MYSHOP_MODE:runtime.mode,MYSHOP_HYBRID_ENABLED:'true',
    MYSHOP_HYBRID_DEVICE:runtime.deviceId,DATABASE_URL:'postgres://myshop_app:'+encodeURIComponent(env.DB_APP_PASSWORD)+'@127.0.0.1:'+runtime.pgPort+'/myshop_local'});
  try{
    await agent.register(grant,ownerToken,controlPassword);
    renameSync(staged,file);
  }finally{await agent.close()}
}
register().catch(()=>{console.error('Registration incomplete. Keep ordering paused and verify the pairing state before retrying.');process.exitCode=1});
