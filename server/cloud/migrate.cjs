// Owner-side migration job only. The HTTP service never imports or runs this file.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {Client} = require('pg');
const manifest = require('./manifest.json');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const read = name => fs.readFileSync(path.join(__dirname,name),'utf8').replace(/\r\n/g,'\n');
const entries = Object.entries(manifest);
// UAT25: the 1.2.16 Cloud upgrade, applied once on top of the sealed 1.2.15 history (preview + approval digest).
const upgrade = require('./upgrade-1.2.16.json');
const upgradeEntries = Object.entries(upgrade.steps);
function verified(name, expected) {
  const sql = read(name);
  if (digest(sql)!==expected) throw Error('Migration checksum mismatch: '+name);
  return sql;
}
async function migrate(client,{approve,preview=false,checkpoint=()=>{}}={}) {
  const query = (sql,params) => client.query(sql,params);
  const rows = async (sql,params) => (await query(sql,params)).rows;
  const plan = entries.map(([file,hash])=>({name:path.basename(file),hash,sql:verified(file,hash)}));
  const checks=require('./check.json');
  const financial=verified('financial-check.sql',checks.sha256);
  const runtime=verified('runtime.sql',checks.runtime);
  const ups = upgradeEntries.map(([file,hash])=>({name:path.basename(file),hash,sql:verified(file,hash)}));
  // Apply the 1.2.16 steps inside the caller's transaction and return what they changed, for the approval evidence.
  async function applyUpgrade(origin){
    // A failed statement would abort the transaction: read approvals only when the column already exists.
    const [hasRole]=await rows(`SELECT EXISTS(SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='accounts' AND column_name='posting_role') AS e`);
    const before=hasRole.e?await rows(`SELECT tenant_id,count(*)::int AS heads FROM accounts WHERE posting_role='operating_expense' GROUP BY tenant_id ORDER BY tenant_id`):[];
    const banksBefore=await rows('SELECT tenant_id,id FROM shop_bank_accounts ORDER BY tenant_id,id');
    for(const step of ups){
      await query(step.sql);
      await checkpoint(step.name,client);
      await query('INSERT INTO schema_migrations(name) VALUES($1)',[step.name]);
      await query('INSERT INTO cloud_migration_hashes VALUES($1,$2,$3)',[step.name,step.hash,origin]);
    }
    const [coverage]=await rows(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND rowsecurity`);
    if(coverage.n!==122) throw Error('Unexpected RLS coverage after 1.2.16 upgrade '+coverage.n);
    const heads=await rows(`SELECT tenant_id,count(*)::int AS heads FROM accounts WHERE posting_role='operating_expense' GROUP BY tenant_id ORDER BY tenant_id`);
    const banks=await rows('SELECT tenant_id,id,name,account_type,balance FROM shop_bank_accounts ORDER BY tenant_id,id');
    return {version:upgrade.version,manifest:digest(JSON.stringify(upgrade)),approvedHeadsBefore:before,approvedHeadsAfter:heads,
      // Stable facts only (no generated ids), so the preview digest equals the applied one.
      paymentAccountsAdded:banks.filter(b=>!banksBefore.some(x=>x.id===b.id)).map(({tenant_id,name,account_type,balance})=>({tenant_id,name,account_type,balance}))};
  }
  // Posting an order invalidates this tenant's report cache in the same transaction.
  // This is an access repair, independent of the sealed financial migration history.
  async function ensureCacheAccess(){
    const [access]=await rows(`SELECT has_table_privilege(r.oid,c.oid,'DELETE') AS allowed
      FROM pg_roles r CROSS JOIN pg_class c
      WHERE r.rolname='myshop_api' AND NOT r.rolsuper AND NOT r.rolbypassrls
        AND c.oid='public.report_aggregates'::regclass AND c.relrowsecurity
        AND pg_get_userbyid(c.relowner)=current_user AND NOT pg_has_role(r.oid,c.relowner,'MEMBER')
        AND (SELECT count(*) FROM pg_policy WHERE polrelid=c.oid)=1
        AND EXISTS (SELECT FROM pg_policies WHERE schemaname='public' AND tablename='report_aggregates'
          AND policyname='tenant_isolation' AND cmd='ALL' AND qual='(tenant_id = get_current_tenant_id())')`);
    if(!access)throw Error('Unexpected report cache role or isolation policy');
    if(!access.allowed)await query('GRANT DELETE ON public.report_aggregates TO myshop_api');
    return !access.allowed;
  }
  await query('BEGIN');
  try {
    await query("SET LOCAL lock_timeout='10s'; SET LOCAL search_path = public,pg_temp; SELECT pg_advisory_xact_lock(1215,120)");
    const [state] = await rows(`SELECT current_user as owner,current_database() as db,
      current_setting('TimeZone') as zone, to_regclass('public.schema_migrations') IS NOT NULL as history,
      to_regclass('public.cloud_migration_hashes') IS NOT NULL as sealed,
      (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') as tables`);
    if (state.owner!=='myshop_migrator') throw Error('Dedicated myshop_migrator required');
    const existing=state.history ? await rows('SELECT name FROM schema_migrations ORDER BY name') : [];
    const names=existing.map(x=>x.name);
    const baseline=plan.slice(0,9);
    const match=list=>names.length===list.length && list.every(x=>names.includes(x.name));
    if(state.sealed) {
      const stamps=await rows('SELECT name,sha256 FROM cloud_migration_hashes');
      const upgraded=ups.filter(u=>names.includes(u.name));
      const full=upgraded.length===ups.length;
      const expected=full?[...plan,...ups]:plan;
      if(upgraded.length && !full) throw Error('Manual reconciliation required: partial 1.2.16 upgrade history');
      if(!match(expected)||stamps.length!==expected.length||expected.some(p=>!stamps.some(s=>s.name===p.name&&s.sha256===p.hash)))
        throw Error('Manual reconciliation required: missing or changed migration history');
      if(!full){
        // A sealed 1.2.15 database: verify it is ready as 1.2.15, then apply 1.2.16 under a reviewed approval.
        const [ready15]=await rows('SELECT ready FROM cloud_schema_ready');
        if(!ready15?.ready) throw Error('Cloud readiness drift');
        const evidence={db:state.db,zone:state.zone,historical:names,...await applyUpgrade('upgrade 1.2.16')};
        const approval=digest(JSON.stringify(evidence));
        if(preview){await query('ROLLBACK');return {status:'preview',approval,evidence}}
        if(approve!==approval) throw Error('Review preview and supply exact approval digest for this 1.2.16 upgrade');
        await query("INSERT INTO cloud_upgrade_proof VALUES('1.2.16',$1,$2)",[approval,evidence]);
        const [ready16]=await rows('SELECT ready FROM cloud_schema_ready');
        if(!ready16?.ready) throw Error('Cloud readiness drift after 1.2.16 upgrade');
        await ensureCacheAccess();
        await query('COMMIT');
        return {status:'upgraded',approval,evidence};
      }
      const [ready]=await rows('SELECT ready FROM cloud_schema_ready');
      if(!ready?.ready) throw Error('Cloud readiness drift');
      const repaired=await ensureCacheAccess();
      await query(preview?'ROLLBACK':'COMMIT');
      return {status:repaired?(preview?'preview':'access repaired'):'already applied'};
    }
    if(state.tables && (!match(baseline)||state.tables!==105))
      throw Error('Manual reconciliation required: unknown or partial schema/history');
    if(!state.tables) await query(`CREATE TABLE schema_migrations(name text PRIMARY KEY,
      applied_at timestamp NOT NULL DEFAULT now(),execution_time_ms integer)`);
    const evidence={db:state.db,zone:state.zone,manifest:digest(JSON.stringify([manifest,require('./check.json')])),historical:names,balances:[]};
    for(const step of plan) {
      const prior=names.includes(step.name);
      if(!prior) {
        if(step.name.startsWith('095-')) await query(financial);
        if(step.name.startsWith('110-')) {
          evidence.tax=await rows(`SELECT DISTINCT p.tenant_id,s.tax_inclusive FROM shop_products p
            LEFT JOIN shop_policies s USING(tenant_id) WHERE p.tax_rate>0 ORDER BY 1`);
        }
        await query(step.sql);
        await checkpoint(step.name,client);
        if(step.name.startsWith('095-')) await query(`ALTER TABLE balance_proof ADD COLUMN after_095 numeric;
          UPDATE balance_proof p SET after_095=b.balance FROM shop_bank_accounts b WHERE (b.tenant_id,b.id)=(p.tenant_id,p.id)`);
        if(step.name.startsWith('096-')) {
          evidence.balances=await rows(`SELECT p.*,b.balance AS after_096,b.balance=p.expected AS reconciled
            FROM balance_proof p JOIN shop_bank_accounts b USING(tenant_id,id) ORDER BY tenant_id,id`);
          const bad=evidence.balances.filter(b=>!b.reconciled);
          if(bad.length) throw Error('Manual reconciliation required: '+JSON.stringify(bad));
        }
        await query('INSERT INTO schema_migrations(name) VALUES($1)',[step.name]);
      }
    }
    await query(`CREATE TABLE cloud_migration_hashes(name text PRIMARY KEY REFERENCES schema_migrations(name),
      sha256 text NOT NULL, origin text NOT NULL);
      CREATE TABLE cloud_upgrade_proof(version text PRIMARY KEY, approval text NOT NULL, evidence jsonb NOT NULL);
      REVOKE ALL ON cloud_migration_hashes,cloud_upgrade_proof,schema_migrations FROM PUBLIC,myshop_api`);
    for (const step of plan) await query('INSERT INTO cloud_migration_hashes VALUES($1,$2,$3)',[step.name,step.hash,names.includes(step.name)?'legacy filename attested':'executed']);
    await query(runtime);
    await ensureCacheAccess();
    const [coverage]=await rows(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND rowsecurity`);
    if(coverage.n!==121) throw Error('Unexpected RLS coverage '+coverage.n+' '+JSON.stringify(await rows("SELECT tablename FROM pg_tables WHERE schemaname='public' AND NOT rowsecurity")));
    const approval=digest(JSON.stringify(evidence));
    if(preview){await query('ROLLBACK');return {status:'preview',approval,evidence}}
    if(state.history && approve!==approval) throw Error('Review preview and supply exact approval digest for this baseline');
    await query("INSERT INTO cloud_upgrade_proof VALUES('1.2.15',$1,$2)",[approval,evidence]);
    // UAT25: a fresh or 1.2.15-history database continues to 1.2.16 in the same transaction (one approval covers both).
    const up=await applyUpgrade('executed');
    await query("INSERT INTO cloud_upgrade_proof VALUES('1.2.16',$1,$2)",[approval,up]);
    const [ready]=await rows('SELECT ready FROM cloud_schema_ready');
    if(!ready?.ready) throw Error('Cloud readiness drift after 1.2.16 upgrade');
    await query('COMMIT');
    return {status:'applied',approval,evidence};
  }catch(error){await query('ROLLBACK');throw error}
}
module.exports={migrate};
if(require.main===module){
  (async()=>{
    const url=process.env.MYSHOP_MIGRATOR_URL;
    if(!url||!['preview','apply'].includes(process.argv[2]))throw Error('Specify preview or apply and a dedicated MYSHOP_MIGRATOR_URL');
    const client=new Client({connectionString:url});
    await client.connect();
    try{console.log(JSON.stringify(await migrate(client,{preview:process.argv[2]==='preview',approve:process.env.MYSHOP_APPROVED_PLAN}),null,2))}
    finally{await client.end()}
  })().catch(e=>{console.error(e.message);process.exitCode=1});
}
