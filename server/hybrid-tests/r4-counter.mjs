import path from 'node:path';

import {getDatabaseService} from '../services/databaseService.js';
import {postRiderReceipt} from '../hybrid/fulfillment.js';
const env=process.env;
if(!/^group_a_(simple|network)$/.test(env.GA_TEST_DB||'')||env.PGHOST!=='127.0.0.1'||
   !env.PROOF_DATA_DIR?.includes('myshop-hybrid-synth-')||!env.R4_SHIFT||!env.R4_TENANT)throw Error('disposable database required');
const db=getDatabaseService();
if(path.resolve((await db.query('SHOW data_directory'))[0].data_directory)!==path.resolve(env.PROOF_DATA_DIR))throw Error('target');
const tenant=env.R4_TENANT;
const pos=db.getPool();
const p={tenant,branch:'local',pos,cashCode:'11180',differenceCode:'11181',epoch:()=>''};
const c=await pos.connect();
await c.query('BEGIN');
process.send('ready');
await new Promise(done=>process.once('message',done));
await postRiderReceipt(c,p,[tenant,'local',env.R4_ORDER],env.R4_KEY,env.R4_SHIFT,env.R4_ACTOR,Number(env.R4_CASH)*100,'invoiced',Date.now());
await c.query('COMMIT');
// Simulate a counter process that exits before acknowledging the handover.
process.exit(87);
