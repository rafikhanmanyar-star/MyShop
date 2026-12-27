// Refuse ambient connections. Only a disposable local cluster created by the test harness.
const {Pool}=require('pg'),fs=require('fs'),assert=require('node:assert/strict');
const {migrate}=require('./migrate.cjs');
const plan=Object.keys(require('./manifest.json'));
if(process.env.PGHOST!=='127.0.0.1'||process.env.PGUSER!=='audit_root'||process.env.PGDATABASE!=='myshop'||Number(process.env.PGPORT)<52000)
  throw Error('Isolated cluster required');
const admin=new Pool({max:1});
async function run(){
 await admin.query('CREATE DATABASE fresh_test OWNER myshop_migrator');
 const fresh=new Pool({database:'fresh_test',max:1});
 const client=await fresh.connect();
 try{
  await client.query('SET ROLE myshop_migrator');
  assert.equal((await migrate(client)).status,'applied');
  assert.equal((await migrate(client)).status,'already applied');
  const cacheAllowed=async()=> (await client.query("SELECT has_table_privilege('myshop_api','public.report_aggregates','DELETE') ok")).rows[0].ok;
  assert.equal(await cacheAllowed(),true);
  await client.query('REVOKE DELETE ON public.report_aggregates FROM myshop_api');
  assert.equal((await migrate(client,{preview:true})).status,'preview');
  assert.equal(await cacheAllowed(),false);
  await client.query('ALTER TABLE report_aggregates DISABLE ROW LEVEL SECURITY');
  await assert.rejects(migrate(client),/Cloud readiness drift/);
  assert.equal(await cacheAllowed(),false);
  await client.query('ALTER TABLE report_aggregates ENABLE ROW LEVEL SECURITY');
  await client.query('ALTER POLICY tenant_isolation ON report_aggregates RENAME TO unexpected_policy');
  await assert.rejects(migrate(client),/report cache/);
  assert.equal(await cacheAllowed(),false);
  await client.query('ALTER POLICY unexpected_policy ON report_aggregates RENAME TO tenant_isolation');
  assert.equal((await migrate(client)).status,'access repaired');
  assert.equal(await cacheAllowed(),true);
  assert.equal((await migrate(client)).status,'already applied');
  console.log('PASS tenant-scoped cache invalidation, preview, unsafe policy refusal and sealed replay');
  await client.query('RESET ROLE');
  await client.query(fs.readFileSync('test-isolation.sql','utf8'));
  console.log('PASS fresh and all ten policies');
  await client.query("SET ROLE myshop_api");
  assert.equal((await client.query('SELECT ready FROM cloud_schema_ready')).rows[0].ready,true);
  await assert.rejects(client.query('SELECT * FROM cloud_upgrade_proof'),/permission denied/);
 }finally{client.release();await fresh.end()}
 const c=await admin.connect();
 try{
  const q=sql=>c.query(sql);
  await q('SET ROLE myshop_migrator;CREATE TABLE schema_migrations(name text primary key,applied_at timestamp default now(),execution_time_ms int)');
  for(const f of plan.slice(0,9)){
    await q(fs.readFileSync(f,'utf8'));
    await c.query('INSERT INTO schema_migrations(name) VALUES($1)',[f.split('/').pop()]);
  }
  await q(`INSERT INTO tenants(id,name,email) VALUES('a','A','a@example.invalid'),('b','B','b@example.invalid');
   INSERT INTO accounts(id,tenant_id,name,code,type) VALUES('a','a','A','11101','Asset'),('b','b','B','11101','Asset'),('oa','a','Offset A','81001','Expense'),('ob','b','Offset B','81001','Expense');
   INSERT INTO shop_bank_accounts(id,tenant_id,name,chart_account_id,balance) VALUES('a','a','Cash','a',100),('b','b','Cash','b',70);
   INSERT INTO journal_entries(id,tenant_id,reference,source_module) VALUES('base','a','base','Opening'),('one','a','one','ShiftClose'),('two','a','two','Manual'),('b','b','b','Opening'),('three','b','three','Manual');
   INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit) VALUES('a','base','a',100,0),('a','one','a',3,0),('a','two','a',5,0),('b','b','b',70,0),('b','three','b',0,7);
   INSERT INTO expense_categories(id,tenant_id,name,account_id) VALUES('cat','b','Synthetic','ob');
   INSERT INTO journal_entries(id,tenant_id,reference,source_module) VALUES('expense','b','expense','Expense');
   INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit) VALUES('b','expense','b',0,2),('b','expense','ob',2,0),('a','base','oa',0,100),('a','one','oa',0,3),('a','two','oa',0,5),('b','b','ob',0,70),('b','three','ob',7,0);
   INSERT INTO expenses(id,tenant_id,account_id,amount,category_id,payment_account_id,expense_date,status,payment_method,journal_entry_id)
   VALUES('expense','b','ob',2,'cat','b',CURRENT_DATE,'paid','BANK','expense');`);
  const balances=async()=> (await q("SELECT balance FROM shop_bank_accounts ORDER BY id")).rows.map(x=>x.balance);
  const baseline=async()=>{
    assert.deepEqual(await balances(),['100.00','70.00']);
    assert.equal((await q('SELECT count(*) n FROM schema_migrations')).rows[0].n,'9');
  };
  await q("INSERT INTO schema_migrations(name) VALUES('095-bank-balance-expenses-variances.sql')");
  await assert.rejects(migrate(c),/partial/);
  await q("DELETE FROM schema_migrations WHERE name LIKE '095-%'");
  await q("UPDATE shop_bank_accounts SET balance=103 WHERE id='a'");
  await assert.rejects(migrate(c,{preview:true}),/Manual reconciliation/);
  await q("UPDATE shop_bank_accounts SET balance=100 WHERE id='a'");
  await q("INSERT INTO shop_bank_accounts(id,tenant_id,name,chart_account_id,balance) VALUES('dup','a','Cash','a',0)");
  await assert.rejects(migrate(c,{preview:true}),/ambiguous/);
  await q("DELETE FROM shop_bank_accounts WHERE id='dup'");
  await q("UPDATE ledger_entries SET debit=4 WHERE journal_entry_id='one' AND account_id='a'");
  await assert.rejects(migrate(c,{preview:true}),/ambiguous/);
  await q("UPDATE ledger_entries SET debit=3 WHERE journal_entry_id='one' AND account_id='a'");
  const {approval,evidence}=await migrate(c,{preview:true});
  assert.deepEqual(evidence.balances.map(b=>b.after_095),['103.00','68.00']);
  console.log('preview',evidence.balances);
  await baseline();
  await assert.rejects(migrate(c,{approve:'wrong'}),/approval digest/);
  for(const code of ['095','096','120']){
    await assert.rejects(migrate(c,{approve:approval,checkpoint:async name=>{
      if(name.startsWith(code))await q('SELECT 1/0');
    }}),/division by zero/);
    await baseline();
  }
  const applied=await migrate(c,{approve:approval});
  assert.deepEqual(applied.evidence,evidence);
  assert.equal((await migrate(c)).status,'already applied');
  assert.deepEqual(await balances(),['108.00','61.00']);
  await q("UPDATE cloud_migration_hashes SET sha256='bad' WHERE name LIKE '096-%'");
  await assert.rejects(migrate(c),/changed migration history/);
  console.log('PASS historical, ambiguous, partial, unapproved, interruption x3, recovery, replay and tamper');
  await q('RESET ROLE');
 }finally{c.release()}
 // UAT25: a genuine sealed 1.2.15 database (built by the baseline job) upgrades once to 1.2.16 under preview and approval.
 {
  const old=require('../cloud-1.2.15-fixture/migrate.cjs');
  await admin.query('CREATE DATABASE upgrade_test OWNER myshop_migrator');
  const pool=new Pool({database:'upgrade_test',max:1});
  const u=await pool.connect();
  try{
   await u.query('SET ROLE myshop_migrator');
   assert.equal((await old.migrate(u)).status,'applied');
   assert.equal((await old.migrate(u)).status,'already applied');
   await u.query(`INSERT INTO tenants(id,name,email) VALUES('up','Up','up@example.invalid');
    INSERT INTO accounts(id,tenant_id,name,code,type,level) VALUES('p6','up','Administrative Expenses','61000','Expense',2),('p8','up','Finance & Other Charges','81000','Expense',2);
    INSERT INTO accounts(id,tenant_id,name,code,type,level,parent_account_id) VALUES('rent','up','Rent Expense','61002','Expense',4,'p6'),('misc','up','Other Expenses','81005','Expense',4,'p8'),
      ('own','up','Rent (custom)','61001','Expense',4,'p6'),('cash','up','Cash on Hand','11101','Asset',4,NULL)`);
   const before=(await u.query('SELECT count(*)::int n FROM journal_entries')).rows[0].n;
   const pv=await migrate(u,{preview:true});
   assert.equal(pv.status,'preview');
   assert.deepEqual(pv.evidence.approvedHeadsAfter,[{tenant_id:'up',heads:1}]);
   assert.equal((await u.query("SELECT count(*)::int n FROM schema_migrations WHERE name LIKE '114-%'")).rows[0].n,0);
   await assert.rejects(migrate(u,{approve:'wrong'}),/approval digest/);
   for(const step of ['114','117','121']){
    await assert.rejects(migrate(u,{approve:pv.approval,checkpoint:async name=>{if(name.startsWith(step))await u.query('SELECT 1/0')}}),/division by zero/);
    assert.equal((await u.query("SELECT count(*)::int n FROM cloud_migration_hashes")).rows[0].n,34);
   }
   const up=await migrate(u,{approve:pv.approval});
   assert.equal(up.status,'upgraded');
   assert.equal((await migrate(u)).status,'already applied');
   const heads=(await u.query("SELECT code FROM accounts WHERE posting_role='operating_expense' ORDER BY code")).rows.map(r=>r.code);
   assert.deepEqual(heads,['61002']);
   assert.equal((await u.query('SELECT count(*)::int n FROM journal_entries')).rows[0].n,before);
   assert.equal((await u.query("SELECT count(*)::int n FROM shop_bank_accounts WHERE tenant_id='up' AND account_type='Cash'")).rows[0].n,1);
   await u.query("UPDATE cloud_migration_hashes SET sha256='bad' WHERE name LIKE '118-%'");
   await assert.rejects(migrate(u),/changed migration history/);
   await u.query("UPDATE cloud_migration_hashes SET sha256=$1 WHERE name LIKE '118-%'",[require('./upgrade-1.2.16.json').steps['../migrations/118-delivery-code-invoice.sql']]);
   await u.query('RESET ROLE');
   await u.query('SET ROLE myshop_api');
   assert.equal((await u.query('SELECT ready FROM cloud_schema_ready')).rows[0].ready,true);
   console.log('PASS sealed 1.2.15 -> 1.2.16 upgrade: preview, approval, interruption x3, single run, replay, tamper, readiness');
  }finally{await u.query('RESET ROLE').catch(()=>{});u.release();await pool.end()}
 }
 await require('./test-pool.cjs')(admin);
}
run().catch(e=>{console.error(e.message,e.where,e.stack);process.exitCode=1}).finally(()=>admin.end());
