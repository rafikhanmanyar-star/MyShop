// Run once per edition on the disposable cluster, never against an installed runtime.
const assert = require('node:assert/strict');
const {Client} = require('pg');
const edition=process.argv[2];
async function run(){
 if(!['simple','network'].includes(edition)||process.env.PGHOST!=='127.0.0.1'||
    process.env.PGUSER!=='audit_root'||process.env.PGDATABASE!=='myshop'||
    !/^5[2-9]\d{3}$|^6[0-3]\d{3}$/.test(process.env.PGPORT))throw Error('Disposable loopback cluster required');
 const root=new Client();
 await root.connect();
 const name='offline_'+edition;
 try{await root.query('CREATE DATABASE '+name)}finally{await root.end()}
 process.env.DATABASE_URL='postgresql://audit_root:'+process.env.PGPASSWORD+'@127.0.0.1:'+process.env.PGPORT+'/'+name;
 process.env.MYSHOP_EDITION=edition;
 process.env.NODE_ENV='test';
 const {getDatabaseService}=await import('../dist/services/databaseService.js');
 const {runMigrations}=await import('../dist/scripts/run-migrations.js');
 const db=getDatabaseService();
 try{
  await runMigrations();
  await runMigrations();
  const rows=await db.query('SELECT name FROM schema_migrations ORDER BY name');
  // UAT25 triage: 31 was written when the offline history ended at 113; 114, 115, 116 (1.2.16) and 117, 118 (UAT25) followed.
  assert.equal(rows.length,36);
  assert.equal(rows.some(x=>/^(089-tenant|090-platform|107-)/.test(x.name)),false);
  const [schema]=await db.query("SELECT to_regclass('backup_settings') b,to_regclass('terminal_pair_requests') lan,to_regclass('cloud_upgrade_proof') cloud");
  assert.deepEqual(schema,{b:'backup_settings',lan:'terminal_pair_requests',cloud:null});
  console.log('PASS '+edition+' fresh PG and repeat, 36 local-only ledger entries');
  await db.execute("DELETE FROM schema_migrations WHERE name LIKE '096-%'");
  await assert.rejects(runMigrations(), /partial migration history/);
  await db.execute("DELETE FROM schema_migrations WHERE name LIKE '095-%'");
  await db.execute(`INSERT INTO tenants(id,name,email) VALUES('t','Test','t@example.invalid');
    INSERT INTO accounts(id,tenant_id,name,code,type) VALUES('cash','t','Cash','11101','Asset'),('offset','t','Offset','81001','Expense');
    INSERT INTO shop_bank_accounts(id,tenant_id,name,chart_account_id,balance) VALUES('bank','t','Bank','cash',5);
    INSERT INTO journal_entries(id,tenant_id,reference,source_module) VALUES('j','t','Test','Manual');
    INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit) VALUES('t','j','cash',5,0),('t','j','offset',0,5)`);
  await assert.rejects(runMigrations(),/Manual reconciliation/);
  assert.equal((await db.query("SELECT name FROM schema_migrations WHERE name LIKE '09_-bank-balance-%'")).length,0);
  await db.execute("UPDATE shop_bank_accounts SET balance=0 WHERE id='bank'");
  await runMigrations();
  await runMigrations();
  assert.equal((await db.query("SELECT balance FROM shop_bank_accounts WHERE id='bank'"))[0].balance,'5.00');
  console.log('PASS '+edition+' partial history, prior correction refusal, financial pair and replay');
 }finally{await db.close()}
}
run().catch(e=>{console.error(e.message);process.exitCode=1});
