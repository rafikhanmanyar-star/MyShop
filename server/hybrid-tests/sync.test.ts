import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createShop,services,purchase,assertBooks} from '../services/corrections/test/kit.js';
import {sellLines,terminal,figures} from '../services/corrections/test/saleKit.js';
import {install,scoped,type Tx} from '../hybrid/store.js';
import {enroll} from '../hybrid/enroll.js';
import {Control} from '../hybrid/registry.js';
import {Connector,exchange} from '../hybrid/connector.js';
import {enqueue,receive,packet,decode,queues,revision2} from '../hybrid/queue.js';
import {migrateFoundation} from '../hybrid/migrate.js';
import {capture,mapLocalBranch} from '../hybrid/capture.js';
import {report,clearReviewedHold} from '../hybrid/recovery.js';

const env=process.env;
describe.skipIf(env.GA_PHASE!=='3')('hybrid foundation / '+env.MYSHOP_EDITION,()=>{
  let lab:any,host:any,local:any,control:any,worker:any,cloud:any,server:any,remote:any,admin:any;
  let S:Awaited<ReturnType<typeof services>>;
  const edition=env.MYSHOP_EDITION!;
  const home='group_a_'+edition;
  const binding={tenant:edition,branch:'one',installation:'PC-'+edition};
  const settings={MYSHOP_EDITION:edition,MYSHOP_MODE:edition==='network'?'network-main':'simple',MYSHOP_HYBRID_ENABLED:'true'};
  const here=(fn:(c:Tx)=>Promise<any>)=>scoped(worker,binding,fn);
  const there=(fn:(c:Tx)=>Promise<any>)=>scoped(cloud,binding,fn);
  const snapshot=()=>here(report);
  const hosted=()=>there(report);
  let allowed=true;
  let failEffect=false;
  const run=(versions=[2,1],pool=worker)=>new Connector({
    pool,env:settings,remote,readEpoch:lab.epoch,versions,
    apply:async c=>{
      if(failEffect)throw Error('effect failed');
      await c.query("SELECT 1");
    }
  });
  const sale=(id:string)=>({operation:id,kind:'changed' as const,payload:'refresh'});
  const rider=(id:string)=>({operation:id,kind:'rider' as const,payload:'arrived'});
  beforeAll(async()=>{
    lab=await import('./helpers.mjs');
    lab.certs();
    local=await lab.database(home);
    host=await lab.database('group_a_old');
    env.DATABASE_URL='postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+home;
    await (await import('../scripts/run-migrations.js')).runMigrations();
    S=await services();
    await install(local,'shop',[queues]);
    await migrateFoundation(host,'host');
    control=await lab.role(home,'hybrid_control');
    worker=await lab.role(home,'hybrid_worker');
    cloud=await lab.role('group_a_old','hybrid_worker');
    admin=new Control(control,lab.owner);
    server=await lab.listen(cloud,exchange(),async()=>allowed);
    remote=server.remote(binding,'a');
    const registry=new Control(await lab.role('group_a_old','hybrid_control'),lab.owner);
    const grant=await registry.approve(binding,remote.fingerprint);
    await enroll(control,settings,remote,lab.owner,grant,lab.epoch);
  });
  afterAll(async()=>{
    server?.api.close();
    await S?.db.close();
    await lab?.shutdown();
  });

  it('preserves v1 work through interrupted migration, upgrades, offline checkout, crash and restore',async()=>{
    const oldId=randomUUID();
    await here(c=>enqueue(c,binding,'shop',sale('initial'),oldId));
    await expect(install(local,'shop',[queues,revision2,'SELECT 1/0'])).rejects.toThrow(/division/);
    expect((await local.query("SELECT count(*)::int n FROM hybrid.history")).rows[0].n).toBe(2);
    expect((await snapshot()).stats.outstanding).toBe('1');
    await migrateFoundation(local,'shop');
    await migrateFoundation(local,'shop');
    expect((await local.query('SELECT recorded_version,id FROM hybrid.events WHERE id=$1',[oldId])).rows[0])
      .toEqual({recorded_version:1,id:oldId});
    await expect(here(c=>enqueue(c,binding,'shop',sale('different'),oldId))).rejects.toThrow('id conflict');
    await expect(here(c=>enqueue(c,binding,'shop',rider('rider')))).rejects.toThrow('forbidden');
    await expect(scoped(local,binding,report)).rejects.toThrow('non-owner');
    await expect(run([3]).once()).rejects.toThrow('denied');
    expect((await snapshot()).stats.outstanding).toBe('1');
    // Automatic background retry honors persisted backoff and drains a v1 backlog.
    expect((await here(c=>c.query('SELECT failures FROM hybrid.progress'))).rows[0].failures).toBe(1);
    const stop=new AbortController();
    const task=run([1]).run(stop.signal);
    try{
      await expect.poll(async()=>(await snapshot()).stats.outstanding,{timeout:12000,interval:250}).toBe('0');
    }finally{stop.abort();await task}
    expect((await hosted()).stats.effects).toBe('1');
    await here(c=>enqueue(c,binding,'shop',sale('initial')));
    await run([2]).once();
    expect((await hosted()).stats.effects).toBe('1');
    expect((await snapshot()).stats.outstanding).toBe('0');
    const v1=await here(async c=>{
      await enqueue(c,binding,'shop',sale('third'));
      return packet(c,1,true);
    });
    const event=decode(1,v1.events[0]);
    await expect(there(async c=>{
      await receive(c,binding,'shop',event);
      await receive(c,binding,'shop',event);
      throw Error('forced rollback');
    })).rejects.toThrow('forced rollback');
    expect((await hosted()).stats.effects).toBe('1');
    await here(c=>enqueue(c,binding,'shop',sale('fourth')));
    const later=await here(c=>packet(c,2,true));
    await expect(there(c=>receive(c,binding,'shop',later.events[1]))).rejects.toThrow('revision gap');
    await run().once();
    expect((await hosted()).stats.effects).toBe('3');

    const s=await createShop(S.db,'bridge');
    const till=await terminal(S.db,s);
    await S.shifts.startShift(s.tenantId,s.cashier,till,0);
    const [{branch_id}]=await S.db.query('SELECT branch_id FROM shop_terminals WHERE id=$1',[till]);
    const sku=await s.product('Offline sale');
    await purchase(S.procurement,s,[{productId:sku,qty:3,cost:60}]);
    await expect(mapLocalBranch(local,binding,'wrong',branch_id)).rejects.toThrow('mapping');
    await mapLocalBranch(local,binding,s.tenantId,branch_id);
    await admin.change(binding,'resume',1);
    await admin.change(binding,'pause',1);
    const dump=join(env.GA_TLS_DIR!,edition+'.dump');
    execFileSync('pg_dump',['-Fc','-f',dump,'-d',home],{windowsHide:true});
    const f0=await figures(S.db,s);
    // Closed socket, not just a pending promise. Rider producers can still record hosted work.
    const port=server.api.address().port;
    await new Promise<void>(done=>server.api.close(()=>done()));
    await expect(run().once()).rejects.toThrow();
    await expect(sellLines(S.shop,s,[[sku,9,100]],{terminalId:till})).rejects.toThrow();
    expect((await snapshot()).stats.queued).toBe('0');
    await sellLines(S.shop,s,[[sku,1,100]],{terminalId:till});
    expect((await snapshot()).stats.queued).toBe('1');
    for(let n=0;n<37;n++)await there(c=>enqueue(c,binding,'host',rider('r-'+n)));
    expect((await hosted()).stats.outstanding).toBe('37');
    expect((await snapshot()).stats.effects).toBe('0');
    server.api.listen(port,'127.0.0.1');await once(server.api,'listening');
    allowed=false;
    await expect(run().once()).rejects.toThrow('denied');
    await sellLines(S.shop,s,[[sku,1,100]],{terminalId:till});
    const f1=await figures(S.db,s);
    expect([f1.onHand-f0.onHand,f1.cash-f0.cash,f1.gl.sales-f0.gl.sales,f1.gl.cogs-f0.gl.cogs]).toEqual([-2,200,-200,120]);
    await assertBooks(S.db,s.tenantId);
    expect((await snapshot()).stats.queued).toBe('2');
    // A migration that writes to multiple tables and then fails must roll back everything.
    const manifest=async()=> (await local.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(q) ORDER BY q.id) FROM hybrid.pending q) work,
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.tenant) FROM hybrid.mapping m) mappings,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM hybrid.events e) events,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.tenant) FROM hybrid.site i) identity`)).rows[0];
    const preserved=await manifest();
    expect(preserved.work).toHaveLength(2);
    expect(preserved.mappings).toHaveLength(1);
    await expect(install(local,'shop',[queues,revision2,capture,
      "UPDATE hybrid.site SET paused=false; DELETE FROM hybrid.pending; DELETE FROM hybrid.mapping; DELETE FROM hybrid.events; SELECT 1/0"
    ])).rejects.toThrow(/division/);
    await migrateFoundation(local,'shop');
    expect(await manifest()).toEqual(preserved);
    allowed=true;
    const child=spawn(process.execPath,['hybrid-tests/crash.mjs',server.origin,JSON.stringify(binding),home,edition],
      {windowsHide:true,stdio:'inherit',timeout:20000});
    expect((await once(child,'exit'))[0]).toBe(42);
    expect((await snapshot()).stats.outstanding).toBe('2');
    expect((await hosted()).stats.effects).toBe('5');
    expect((await hosted()).stats.outstanding).toBe('37');
    await host.query("UPDATE hybrid.site SET deadline=now()-interval '1 second' WHERE tenant=$1",[edition]);
    failEffect=true;
    await expect(run().once()).rejects.toThrow('effect failed');
    expect((await snapshot()).stats.effects).toBe('0');
    expect((await hosted()).stats.outstanding).toBe('37');
    failEffect=false;
    for(const v of [[1],[2],[1,2],[2]])await run(v).once();
    const result=await snapshot();
    expect(result.site.paused).toBe(true);
    expect(result.stats).toEqual({queued:'0',outstanding:'0',effects:'37'});
    expect((await hosted()).stats).toEqual({queued:'0',outstanding:'0',effects:'5'});
    expect((await there(c=>c.query('SELECT peer_paused,failures FROM hybrid.progress'))).rows[0]).toEqual({peer_paused:true,failures:0});
    expect((await S.db.query('SELECT count(*)::int n FROM shop_sales WHERE tenant_id=$1',[s.tenantId]))[0].n).toBe(2);
    // Same business key with changed evidence. Do not consume or ACK that record.
    await there(c=>enqueue(c,binding,'host',{...rider('r-0'),payload:'failed'}));
    await expect(run().once()).rejects.toThrow('business conflict');
    expect((await snapshot()).stats.effects).toBe('37');
    expect((await here(c=>c.query("SELECT reason FROM hybrid.progress"))).rows[0].reason).toBe('business conflict');
    expect((await hosted()).stats.outstanding).toBe('1');
    expect((await snapshot()).site.paused).toBe(true);

    // Actual pre-outage PostgreSQL dump restored into a sibling DB. No epoch hint, so
    // recovery must detect regressed acknowledged history on the wire.
    const copy=edition==='simple'?'group_a_restore':'group_a_copy';
    execFileSync('createdb',[copy],{windowsHide:true});
    execFileSync('pg_restore',['--exit-on-error','-d',copy,dump],{windowsHide:true});
    const stale=await lab.role(copy,'hybrid_worker');
    expect((await scoped(stale,binding,report)).stats.effects).toBe('0');
    expect(await run([1],stale).once()).toBe('review');
    expect((await hosted()).site.review).toBe(true);
    expect((await scoped(stale,binding,report)).site.review).toBe(true);
    expect((await hosted()).stats.effects).toBe('5');
    expect((await hosted()).stats.outstanding).toBe('1');
    expect(await run().once()).toBe('review');
    const before=await snapshot();
    await expect(clearReviewedHold(control,binding,lab.owner,{...before,stats:{}},'original','case-1')).rejects.toThrow('stale report');
    await clearReviewedHold(control,binding,lab.owner,before,'original','synthetic-case-1');
    expect((await snapshot()).site.paused).toBe(true);
    expect(await run().once()).toBe('review'); // host still fenced
  });
});
