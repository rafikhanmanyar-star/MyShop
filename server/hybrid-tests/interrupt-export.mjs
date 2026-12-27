// Disposable PG runner only. Exit this child at the publication boundary.
import fs from 'node:fs';
import path from 'node:path';
import {getDatabaseService} from '../services/databaseService.js';
import {processOneReportExportJob} from '../services/reporting/reportExportWorker.js';
const env=process.env;
if(!/^group_a_(simple|network)$/.test(env.GA_TEST_DB||'')||env.PGHOST!=='127.0.0.1'||
   !env.PROOF_DATA_DIR?.includes('myshop-hybrid-synth-')||!env.R4_JOB)throw Error('disposable database required');
if(path.resolve((await getDatabaseService().query('SHOW data_directory'))[0].data_directory)!==path.resolve(env.PROOF_DATA_DIR))throw Error('target');
const rename=fs.renameSync;
fs.renameSync=(from,to)=>{
  if(path.basename(String(to))!==env.R4_JOB+'.csv')throw Error('unexpected job');
  if(env.R4_STOP==='before')process.exit(81);
  rename(from,to);
  process.exit(82);
};
await processOneReportExportJob();
process.exit(83);
