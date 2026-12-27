import { getDatabaseService } from '../dist/services/databaseService.js'
import { recordReceipt,receiptInventory } from '../dist/services/postingRoles.js'
import { getExpenseService } from '../dist/services/expenseService.js'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
const {PGUSER,PGHOST,GA_TEST_DB,PROOF_DATA_DIR,DATABASE_URL,PGPORT}=process.env
assert(PGUSER==='proof_root'&&PGHOST==='127.0.0.1'&&/^group_a_(simple|network)$/.test(GA_TEST_DB))
const url=new URL(DATABASE_URL)
assert(url.hostname===PGHOST&&url.port===PGPORT&&url.pathname==='/'+GA_TEST_DB)
assert(/myshop-hybrid-synth-[a-f0-9]{32}/.test(PROOF_DATA_DIR))
const db=getDatabaseService()
try {
  assert.equal(resolve((await db.query('SHOW data_directory'))[0].data_directory),resolve(PROOF_DATA_DIR))
  const [op,tenant,owner,key]=process.argv.slice(2)
  if(op==='schedule'){
    const result=await getExpenseService().processDueRecurring(tenant,key,owner,'admin')
    assert.equal(result.created,0)
    console.log('R10CHILD '+JSON.stringify({op,created:result.created}))
  } else {
    if(op==='upload')await recordReceipt(db,tenant,key,owner)
    const items=await receiptInventory(db,tenant)
    assert.equal(items.length,1)
    const {inventory_id,reason,references_found}=items[0]
    console.log('R10CHILD '+JSON.stringify({op,inventory_id,reason,references_found}))
  }
} finally {await db.close()}
