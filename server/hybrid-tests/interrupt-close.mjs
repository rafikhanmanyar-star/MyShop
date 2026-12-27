import path from 'node:path';
import pg from 'pg';
import {getDatabaseService} from '../services/databaseService.js';
import {getShiftService} from '../services/shiftService.js';
const env=process.env;
if(!/^group_a_(simple|network)$/.test(env.GA_TEST_DB||'')||env.PGHOST!=='127.0.0.1'||
   !env.PROOF_DATA_DIR?.includes('myshop-hybrid-synth-')||!env.R4_SHIFT||!env.R4_TENANT)throw Error('disposable database required');
const db=getDatabaseService();
if(path.resolve((await db.query('SHOW data_directory'))[0].data_directory)!==path.resolve(env.PROOF_DATA_DIR))throw Error('target');
const original=pg.Client.prototype.query;
pg.Client.prototype.query=function(...args){
  const result=original.apply(this,args);
  if(/UPDATE cashier_shifts\s+SET closing_cash_expected/i.test(args[0])&&args[1]?.[5]===env.R4_SHIFT){
    return result.then(r=>process.exit(r.rowCount===1?84:85));
  }
  return result;
};
await getShiftService().closeShift(env.R4_TENANT,env.R4_SHIFT,{closingCashActual:50,varianceReason:'synthetic'});
process.exit(86);
