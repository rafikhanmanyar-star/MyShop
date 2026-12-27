import {mapSyntheticExpenses} from '../services/corrections/test/kit.js';
import { buildSalePayload } from '../../client/src/components/shop/pos/state/buildSalePayload';
import { replayTenders } from '../services/corrections/saleLines.js';
import { beforeAll, afterAll, describe, it, vi, expect } from 'vitest';
import { resolve } from 'node:path';
import { createShop, services, correct, user, purchase, accountNet, assertBooks } from '../services/corrections/test/kit.js';
import { returnLines, sellLines, terminal } from '../services/corrections/test/saleKit.js';

const env = process.env;
describe.skipIf(!env.GA_TEST_DB)('Overnight drawer', () => {
  let S: Awaited<ReturnType<typeof services>>;
  beforeAll(async () => {
    const name = env.GA_TEST_DB!;
    expect(name).toMatch(/^group_a_(simple|network)$/);
    expect(env.PGHOST).toBe('127.0.0.1');
    expect(env.PGUSER).toBe('proof_root');
    expect(env.PROOF_DATA_DIR).toMatch(/myshop-hybrid-synth-[a-f0-9]{32}/);
    env.DATABASE_URL = 'postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+name;
    const db = (await import('../services/databaseService.js')).getDatabaseService();
    expect(resolve((await db.query('show data_directory'))[0].data_directory)).toBe(resolve(env.PROOF_DATA_DIR!));
    await (await import('../scripts/run-migrations.js')).runMigrations();
    S = await services();
    env.MYSHOP_MODE=env.MYSHOP_EDITION==='simple'?'simple':'network-main';
    env.MYSHOP_HYBRID_ENABLED='true';
    await S.db.query('CREATE SCHEMA IF NOT EXISTS hybrid');
    await S.db.query('CREATE TABLE hybrid.mapping(tenant text,branch text,local_tenant text,local_branch text)');
    await S.db.query('CREATE TABLE hybrid.orders(tenant text,branch text,id uuid,customer text,request jsonb)');
    await S.db.query('CREATE TABLE hybrid.dispatch(tenant text,branch text,id uuid,rider text,ticket jsonb,stage text)');
    await S.db.query('CREATE TABLE hybrid.receipts(tenant text,branch text,id uuid,receipt uuid,tenant_id text,shift_id text,actor text,amount bigint CHECK(amount>0), received timestamptz DEFAULT now(), PRIMARY KEY(tenant,branch,receipt))');
  });
  afterAll(async () => { await S?.db.close(); });


  async function r5Tour(shop:any,t:string,kind:string,items?:Record<string,any[]>,change?:()=>Promise<void>) {
    if(!env.R5_TOUR)return;
    const tenant=shop.tenantId;
    const [row]=await S.db.query("SELECT branch_id FROM shop_terminals WHERE id=$1 AND tenant_id=$2",[t,tenant]);
    const branch=row.branch_id,device=crypto.randomUUID();
    if(env.MYSHOP_EDITION==='network')await S.db.query("INSERT INTO shop_terminals(tenant_id,branch_id,name,code,device_id) VALUES($1,$2,'Main PC','T-MAIN-01',$3)",[tenant,branch,device]);
    const saved=env.JWT_SECRET;
    env.JWT_SECRET=crypto.randomUUID();
    env.CLIENT_DIST_PATH=resolve(env.R8_CLIENT!);
    const {createApp}=await import('../api/app.js');
    const app=createApp();
    app.locals.reportWarehouse={tenant,branch,warehouse:shop.warehouseId};
    const listener=app.listen(0,'127.0.0.1');
    try{
      await new Promise<void>(done=>listener.once('listening',done));
      const port=(listener.address() as any).port;
      const login=(await import('../services/corrections/test/kit.js')).PASSWORD;
      const exercise=(await import('node:module')).createRequire(import.meta.url)('./carry12.cjs');
      const params={base:'http://127.0.0.1:'+port,tenant,branch,mode:env.MYSHOP_EDITION,device,login,change,dir:env.R5_TOUR,kind,items};
      if(kind==='calendar'){
        for(const zone of ['Asia/Karachi','UTC','America/Los_Angeles']){
          await exercise({...params,kind:'calendar-'+zone.replace('/','-'),items:{...items,zone}});
        }
      }else await exercise(params);
    }finally{
      listener.closeAllConnections();await new Promise<void>(done=>listener.close(()=>done()));
      if(saved===undefined)delete env.JWT_SECRET;else env.JWT_SECRET=saved;
    }
  }
  async function fixture(opening=1650){
    const s=await createShop(S.db,'drawer');
    const t=await terminal(S.db,s), id=s.tenantId;
    const milk=await s.product('Milk',60), tea=await s.product('Tea',130);
    const bill=await purchase(S.procurement,s,[{productId:milk,qty:12,cost:60},{productId:tea,qty:10,cost:130}]);
    const a=await S.shifts.startShift(id,s.cashier,t,opening);
    const stats=()=>S.shifts.getShiftStats(id,a.id);
    const cash=(amount:number)=>({method:'Cash',amount,bankAccountId:s.cashId});
    const card=(amount:number)=>({method:'Card',amount,bankAccountId:s.bankId});
    const sale=(pay:ReturnType<typeof cash>[])=>sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:a.id,terminalId:t,pay});
    const linked=async()=>Number((await S.db.query('SELECT balance FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2',[id,s.cashId]))[0].balance);
    return {bill,s,id,t,milk,tea,a,stats,cash,card,sale,linked};
  }



  it('12 catalogue after split return and role revocation',async()=>{
    const {s,id,t,a,cash,card,milk,tea,stats}=await fixture(0)
    const [{branch_id:branch}]=await S.db.query('select branch_id from shop_terminals where tenant_id=$1 and id=$2',[id,t])
    const ref=await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:a.id,terminalId:t,branchId:branch,pay:[cash(300),card(200)]})
    const ticket=crypto.randomUUID(),now=Date.now()
    await S.db.query("insert into hybrid.mapping values('remote','a',$1,$2)",[id,branch])
    await S.db.query("insert into hybrid.orders values ('remote','a',$1,'buyer',$2)",[ticket,JSON.stringify({contact:{riders:[{id:'r12',name:'Sample R'}]}})])
    await S.db.query("insert into hybrid.dispatch values ('remote','a',$1,'r12',$2,'invoiced')",[ticket,JSON.stringify({picked:now-10000,delivered:now,posted:now+1000,challan:'Fixture',invoice:'R12',collected:100000,difference:4000})])
    for(const value of [20000,80000])await S.db.query("insert into hybrid.receipts values ('remote','a',$1,$2,$3,null,$4,$5,to_timestamp($6/1000.0))",[ticket,crypto.randomUUID(),id,s.owner,value,now+2000])
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    const date=await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id)
    const q=(sql:string)=>S.db.query(sql,[id])
    const snapshot=async()=>({ref,date,bills:await q("select id,bill_number,total_amount from purchase_bills where tenant_id=$1"),sales:await q("select id,sale_number,grand_total from shop_sales where tenant_id=$1"),lines:await q("select j.id,j.reference,j.source_id,a.code,l.debit,l.credit from journal_entries j join ledger_entries l on j.id=l.journal_entry_id and j.tenant_id=l.tenant_id join accounts a on a.id=l.account_id and a.tenant_id=l.tenant_id where j.tenant_id=$1 order by j.id,a.code,l.id"),cash:(await stats()).expectedCash})
    const before=await snapshot()
    await r5Tour(s,t,'catalog12',{date},async()=>{await S.db.query("update users set role='pos_cashier' where tenant_id=$1 and id=$2",[id,s.accountant])})
    expect(await snapshot()).toEqual(before)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-catalog12-source.json'),JSON.stringify(before))
  },180000)
  it('12 settings by role',async()=>{
    const {s,t}=await fixture(0)
    await r5Tour(s,t,'config12')
  },220000)
  it('R9 queues',async()=>{
    const {s,id,t,sale,cash,card,stats}=await fixture(0)
    const uid=await sale([cash(300),card(200)])
    const network=env.MYSHOP_EDITION==='network'
    let manual
    if(network){
    const ar = await S.accounting.getOrCreateAccountByCode(s.tenantId, '11201', 'Trade Receivables', 'Asset');
    const inc = await S.accounting.getOrCreateAccountByCode(s.tenantId, '41001', 'Retail Sales', 'Income');
    const j = await S.db.query(`INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, status) VALUES ($1, NOW(), 'KH-OPEN', 'Opening', 'Khata', 'Posted') RETURNING id`, [s.tenantId]);
    await S.db.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 700, 0), ($1, $2, $4, 0, 700)`, [s.tenantId, j[0].id, ar, inc]);
    const k = await S.db.query(
      `INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, note, entry_source, journal_entry_id) VALUES ($1, $2, 'debit', 700, 'Opening balance', 'manual', $3) RETURNING id`,
      [s.tenantId, s.customerId, j[0].id]
    );
      manual=k[0].id
    }
    const {cashSourceFor,key}=await import('../services/corrections/test/kit.js')
    await S.db.query("INSERT INTO shop_settings (tenant_id,approvals) VALUES ($1,$2::jsonb) ON CONFLICT (tenant_id) DO UPDATE SET approvals=excluded.approvals",[id,JSON.stringify({expenses:false,corrections:true,priceOverride:false,discountsAbovePct:null})])
    const payload={entity:network?'khata_entry':'sale',id:network?manual:uid,action:'reverse',cashSource:await cashSourceFor(s,'cashier')} as const
    const actor=user(s,'cashier')
    const p=await S.engine.previewCorrection(id,actor,payload)
    const req=await S.engine.submitCorrection(id,actor,{...payload,reason:'Check split receipt',idempotencyKey:key(),sendForApproval:true,previewHash:p.previewHash})
    expect(req.status).toBe('pending')
    const before=(await stats()).expectedCash
    await r5Tour(s,t,'queues',{},async()=>{
      await S.db.query("select pg_notify('daily_report_updated', $1)",[JSON.stringify({tenantId:'foreign',type:'daily_report_updated',marker:'denied'})])
      await S.db.query("select pg_notify('daily_report_updated', $1)",[JSON.stringify({tenantId:id,type:'daily_report_updated',marker:'authorized'})])
    })
    const row=(await S.db.query("select status,decision_reason from correction_requests where id=$1",[req.requestId]))[0]
    expect(row.status).toBe('rejected')
    expect((await stats()).expectedCash).toBe(before)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-history.json'),JSON.stringify({row,before,after:(await stats()).expectedCash}))
  },90000)
  it('R9 Cloud channels',async()=>{
    const {id}=await fixture(0)
    const pool=S.db.getPool()!
    const q=(sql:string,...args:any[])=>S.db.query(sql,args)
    const [branch]=await q('SELECT id FROM shop_branches WHERE tenant_id=$1',id)
    await q("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$1,'Synthetic',$2,'MOBILE')",id,'+923000000000')
    await q("INSERT INTO mobile_customers(id,tenant_id,phone,name) VALUES($1,$1,$2,'Synthetic')",id,'+923000000000')
    const [o]=await q("INSERT INTO mobile_orders(tenant_id,customer_id,branch_id,order_number,status,grand_total,subtotal,payment_method) VALUES($1,$1,$2,$1,'OutForDelivery',100,100,'COD') RETURNING id",id,branch.id)
    const mode=env.MYSHOP_EDITION!
    const {EventEmitter}=await import('node:events')
    const trace=(x:any)=>require('fs').appendFileSync(resolve(env.R5_TOUR!,mode+'-channels.jsonl'),JSON.stringify({...x,total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount,checked:pool.totalCount-pool.idleCount})+'\n')
    const oldMode=env.MYSHOP_MODE
    try{
      env.MYSHOP_EDITION='cloud';delete env.MYSHOP_MODE
      vi.resetModules()
      vi.doMock('../services/databaseService.js',async orig=>({...await orig<any>(),getDatabaseService:()=>S.db}))
      expect((await import('../config/edition.js')).EDITION).toBe('cloud')
      const specs=[
 ['shop','/realtime/stream','daily_report_updated'],
 ['accounting','/reports/daily/stream','daily_report_updated'],
 ['mobileOrders','/stream','new_mobile_order mobile_order_updated password_reset_request mobile_user_activity'],
 ['mobile','/notifications/stream','mobile_order_updated new_mobile_order customer_feedback_updated'],
 ['mobile','/orders/:id/stream','mobile_order_updated'],
 ['rider','/stream','mobile_order_updated'],
 ['voiceOrders','/stream','new_voice_order voice_order_updated','shopVoiceOrdersRouter'],
 ['orderCenter','/stream','new_mobile_order mobile_order_updated new_voice_order voice_order_updated order_center_updated','shopOrderCenterRouter'],
]
      const sender=await pool.connect()
      try{
        for(const [name,path,list,key] of specs){
          const routes=await ({shop:()=>import('../api/routes/shop.js'),accounting:()=>import('../api/routes/accounting.js'),mobileOrders:()=>import('../api/routes/mobileOrders.js'),mobile:()=>import('../api/routes/mobile.js'),rider:()=>import('../api/routes/rider.js'),orderCenter:()=>import('../api/routes/orderCenter.js'),voiceOrders:()=>import('../api/routes/voiceOrders.js')} as any)[name]()
          const handler=routes[key||'default'].stack.find((x:any)=>x.route?.path===path).route.stack.at(-1).handle
          const channel=list.split(' ')[0]
          const actors=[]
          trace({name,path,stage:'before'})
          for(const tenantId of [id,'foreign']){
            const req=Object.assign(new EventEmitter(),{tenantId,customerId:id,params:{id:o.id},riderId:'r9'})
            const writes:any[]=[]
            const res=Object.assign(new EventEmitter(),{writeHead(){},write:(v:string)=>{writes.push(JSON.parse(v.slice(6)));return true},end(){},status(){return this},json(){this.emit('finish')}})
            await handler(req,res)
            if(tenantId==='foreign'&&path.startsWith('/orders/'))expect(writes.length).toBe(0)
            else expect(writes.length).toBe(1)
            actors.push({req,res,writes})
          }
          trace({name,path,stage:'listening'})
          const fire=async()=>sender.query("select pg_notify($1,$2)",[channel,JSON.stringify({tenantId:id,customerId:id,orderId:o.id,riderId:'r9',marker:true})])
          await fire()
          const until=Date.now()+2000
          while(actors[0].writes.length===1&&Date.now()<until)await new Promise(r=>setTimeout(r,10))
          for(const a of actors){a.res.emit('close');a.req.emit('close')}
          while(pool.totalCount-pool.idleCount>1&&Date.now()<until)await new Promise(r=>setTimeout(r,10))
          await fire()
          const delivered=actors.map(a=>a.writes.filter(w=>w.marker||w.payload?.marker).length)
          const callbacks=(pool as any)._clients.reduce((n:number,c:any)=>n+c.listenerCount('notification'),0)
          trace({name,path,stage:'after',delivered,callbacks})
          expect(delivered).toEqual([1,0])
          expect(callbacks).toBe(0)
          expect(pool.totalCount-pool.idleCount).toBe(1)
        }
      }finally{sender.release();trace({stage:'sender returned'})}
    }finally{vi.doUnmock('../services/databaseService.js');env.MYSHOP_EDITION=mode;env.MYSHOP_MODE=oldMode;vi.resetModules()}
  },60000)
  it('R9 journal navigation',async()=>{
    const {s,id,t,sale,cash,card,milk}=await fixture(0)
    const ref=await sale([cash(300),card(200)])
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    const [source]=await S.db.query('SELECT reference FROM journal_entries WHERE tenant_id=$1 and source_id=$2',[id,ref])
    expect(source?.reference).toBeTruthy()
    const q=(sql:string)=>S.db.query(sql,[id])
    const stamp=new Date().toISOString()
    for(let first=1;first<=5001;first+=200)await q(`WITH seeded AS (
      INSERT INTO journal_entries(tenant_id,date,reference,description,status,source_module,created_at)
      SELECT $1,current_date,'BOUND-'||lpad(n::text,5,'0'),'Synthetic equal time','Posted','Manual','${stamp}'
      FROM generate_series(${first},${Math.min(first+199,5001)}) n RETURNING id
    ),ac AS (SELECT id,row_number() OVER (ORDER BY id) n FROM accounts WHERE tenant_id=$1 ORDER BY id LIMIT 2)
    INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit)
    SELECT $1,seeded.id,ac.id,(ac.n=1)::int,(ac.n=2)::int FROM seeded CROSS JOIN ac`)
    const rows=await q("SELECT reference FROM journal_entries WHERE tenant_id=$1 AND reference LIKE 'BOUND-%' ORDER BY date DESC,created_at DESC,id DESC")
    await r5Tour(s,t,'ledger',{ref,source:source.reference,ordered:rows.map((x:any)=>x.reference)})
  },150000)
  it('R9 saved closing',async()=>{
    const {id,s,t,a}=await fixture(1650)
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650})
    const b=await S.shifts.startShift(id,s.cashier,t,3080)
    await S.shifts.closeShift(id,b.id,{closingCashActual:3080})
    const read=()=>S.db.query("SELECT id,business_date,status,md5(z_snapshot::text) digest,(SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals FROM cashier_shifts WHERE tenant_id=$1 ORDER BY opening_time",[id])
    const before=await read()
    expect(before).toHaveLength(2)
    expect(before[0].business_date).toEqual(before[1].business_date)
    await r5Tour(s,t,'closing',{ids:[a.id,b.id]})
    expect(await read()).toEqual(before)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-close.json'),JSON.stringify({before,after:await read()}))
  },90000)
  it('11 payroll with reminder, skip, backlog, race, denial and reversal',async()=>{
    const {s,id,t}=await fixture(0)
    await mapSyntheticExpenses(S,id)
    const q=(sql:string)=>S.db.query(sql,[id])
    const [cat]=await q('SELECT account_id,id FROM expense_categories WHERE tenant_id=$1 AND is_system AND sort_order=2')
    await r5Tour(s,t,'payroll',{cat:cat.id,bank:s.bankId})
    const records=()=>q("SELECT id,expense_date::date::text,amount,payee_name,account_id,created_by,journal_entry_id,recurring_id FROM expenses WHERE tenant_id=$1 ORDER BY expense_date,id")
    const before=await records()
    expect(before).toHaveLength(2)
    for(const row of before){
      expect(row).toMatchObject({created_by:s.owner,account_id:cat.account_id,payee_name:'Payroll11'})
      expect(row.journal_entry_id).toBeTruthy()
    }
    const {result}=await correct(S.engine,s,'owner','expense',before[0].id,'reverse')
    expect(result.status).toBe('applied')
    const after=await records()
    expect(after).toEqual(expect.arrayContaining(before))
    const history=await q("SELECT next_run_date,end_day,auto_generate,occurrence_history FROM recurring_expenses WHERE tenant_id=$1 ORDER BY auto_generate")
    expect(history[1].occurrence_history.map((x:any)=>x.action)).toEqual(['skip','future'])
    const audit=await q("SELECT action,created_at FROM audit_log WHERE tenant_id=$1 ORDER BY created_at")
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-payroll.json'),JSON.stringify({before,after,history,audit}))
    await assertBooks(S.db,id)
  },130000)
  it('11 grid checks filtered registers on both sides of role boundary',async()=>{
    const {s,id,t}=await fixture(0)
    await mapSyntheticExpenses(S,id)
    const accountId=await S.accounting.getOrCreateAccountByCode(id,'61002','Rent','Expense')
    const today=await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id)
    for(const [description,amount] of [['Journey11',35],['Other11',14]] as const)
      await S.expenses.createExpense(id,{expenseDate:today,accountId,amount,paymentAccountId:s.bankId,description,createdBy:s.owner})
    const snapshot=()=>S.db.query("SELECT id,amount,account_id,created_by,journal_entry_id FROM expenses WHERE tenant_id=$1 ORDER BY id",[id])
    const source=await snapshot()
    expect(source).toHaveLength(2)
    await r5Tour(s,t,'grid')
    expect(await snapshot()).toEqual(source)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-grid.json'),JSON.stringify({source,after:await snapshot()}))
  },170000)
  it('12 restricted rollover',async()=>{
    const {s,id,t,cash,sale,a,stats}=await fixture(0)
    const [day]=await S.db.query("update cashier_shifts set opening_time=now()-interval '1 day', business_date=(now() at time zone 'Asia/Karachi')::date-1,is_day=$3 where tenant_id=$1 and id=$2 returning business_date::text as prior",[id,a.id,env.MYSHOP_EDITION==='simple'])
    await sale([cash(430)])
    const before=await stats()
    expect(before.expectedCash).toBe(430)
    await r5Tour(s,t,'roll',{prior:day.prior})
    expect((await stats()).expectedCash).toBe(430)
    expect((await S.db.query('select status from cashier_shifts where tenant_id=$1 and id=$2',[id,a.id]))[0].status).toBe('open')
  },130000)
  it('11 daily failure and recovery',async()=>{
    const {s,t,cash,sale}=await fixture(0)
    await sale([cash(430)])
    await r5Tour(s,t,'daily')
  },90000)
  it('12 distinct saved dates and active carry',async()=>{
    const {id,s,t,a}=await fixture(1650)
    const [day]=await S.db.query("UPDATE cashier_shifts SET business_date=(now() at time zone 'Asia/Karachi')::date-1,opening_time=(((now() at time zone 'Asia/Karachi')::date-1+time '23:50') at time zone 'Asia/Karachi') WHERE tenant_id=$1 and id=$2 returning business_date::text d,(business_date+1)::text today",[id,a.id])
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650})
    const b=await S.shifts.startShift(id,s.cashier,t,3080)
    await S.db.query("UPDATE cashier_shifts SET business_date=$3 WHERE tenant_id=$1 AND id=$2",[id,b.id,day.today])
    await S.shifts.closeShift(id,b.id,{closingCashActual:3080})
    const [other]=await S.db.query("insert into shop_terminals(tenant_id,branch_id,name,code) select tenant_id,branch_id,'Second','CARRY' from shop_terminals where tenant_id=$1 and id=$2 returning id",[id,t])
    const c=await S.shifts.startShift(id,s.owner,other.id,122)
    await S.db.query("UPDATE cashier_shifts SET business_date=$3::date,opening_time=(($3::date+time '22:50') at time zone 'Asia/Karachi') WHERE tenant_id=$1 and id=$2",[id,c.id,day.d])
    const read=()=>S.db.query("SELECT id,business_date::text,opening_time,closing_time,status,opening_cash,closing_cash_actual,md5(z_snapshot::text) digest,(SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals FROM cashier_shifts WHERE tenant_id=$1 ORDER BY opening_time",[id])
    const before=await read()
    expect(before.map((r:any)=>r.business_date)).toEqual([day.d,day.d,day.today])
    expect(before[0].status).toBe('open')
    await r5Tour(s,t,'distinct',{ids:[a.id,b.id],date:day.d,today:day.today})
    const after=await read()
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-distinct.json'),JSON.stringify({before,after}))
    expect(after).toEqual(before)
  },140000)
  it('11 dated closing',async()=>{
    const {id,s,t,a}=await fixture(1650)
    const [day]=await S.db.query("UPDATE cashier_shifts SET business_date=(now() at time zone 'Asia/Karachi')::date-1,opening_time=(((now() at time zone 'Asia/Karachi')::date-1+time '23:50') at time zone 'Asia/Karachi') WHERE tenant_id=$1 and id=$2 returning business_date::text d",[id,a.id])
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650})
    const b=await S.shifts.startShift(id,s.cashier,t,3080)
    await S.db.query("UPDATE cashier_shifts SET business_date=$3 WHERE tenant_id=$1 AND id=$2",[id,b.id,day.d])
    await S.shifts.closeShift(id,b.id,{closingCashActual:3080})
    const read=()=>S.db.query("SELECT id,business_date::text,opening_time,closing_time,status,md5(z_snapshot::text) digest,(SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals FROM cashier_shifts WHERE tenant_id=$1 ORDER BY opening_time",[id])
    const before=await read()
    expect(before).toHaveLength(2)
    expect(before[0].business_date).toEqual(before[1].business_date)
    expect(before[0].business_date).toBe(day.d)
    expect(new Date(before[0].closing_time).getTime()).toBeGreaterThan(new Date(before[0].opening_time).getTime())
    await r5Tour(s,t,'dated',{ids:[a.id,b.id],date:day.d})
    expect(await read()).toEqual(before)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-dated.json'),JSON.stringify({before,after:await read()}))
  },90000)
  it('R9 expense owner expense and persisted register',async()=>{
    const {s,id,t}=await fixture(0)
    await mapSyntheticExpenses(S,id)
    const fs=await import('node:fs')
    const dir=resolve(env.PROOF_DATA_DIR!,'..','isolated-expense-'+crypto.randomUUID())
    expect(dir).toMatch(/myshop-hybrid-synth-[a-f0-9]{32}/)
    fs.mkdirSync(dir)
    const rows=async()=>S.db.query("SELECT id,amount,account_id,created_by,payment_account_id,reference_number as ref,payee_name,attachment_url,journal_entry_id FROM expenses WHERE tenant_id=$1",[id])
    const balance=async()=>Number((await S.db.query("SELECT balance FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2",[id,s.bankId]))[0].balance)
    const start=await balance()
    expect(await rows()).toHaveLength(0)
    const mock=vi.spyOn(process,'cwd').mockReturnValue(dir)
    try{
      const [cat]=await S.db.query('SELECT account_id,id FROM expense_categories WHERE tenant_id=$1 AND is_system AND sort_order=2',[id]); await r5Tour(s,t,'expense9',{cat:cat.id,bank:s.bankId},async(phase?:string)=>{ if(phase==='created'){expect(await balance()).toBe(start-25);return}
        expect(await rows()).toHaveLength(0)
        expect(await balance()).toEqual(start)
      })
    }finally{mock.mockRestore()}
    const list=(await rows()).filter((x:any)=>x.ref==="BATCH9-LAB")
    expect(list).toHaveLength(1)
    const [r]=list
    expect(r.ref).toBe('BATCH9-LAB')
    expect(r.payee_name).toBe('Synthetic power')
    expect(r.created_by).toBe(s.owner)
    expect(r.payment_account_id).toBe(s.bankId)
    expect(Number(r.amount)).toBe(25)
    expect(fs.readdirSync(resolve(dir,'uploads/expense'))).toHaveLength(1)
    expect(fs.existsSync(dir+r.attachment_url)).toBe(true)
    const journal=await S.db.query("SELECT account_id,debit,credit FROM ledger_entries WHERE tenant_id=$1 AND journal_entry_id=$2",[id,r.journal_entry_id])
    expect(journal).toHaveLength(2)
    expect(journal.some(x=>x.account_id===r.account_id&&Number(x.debit)===25)).toBe(true)
    expect(journal.some(x=>Number(x.credit)===25)).toBe(true)
    const end=await balance()
    expect(end).toBe(start-78)
    const changes=await S.db.query("SELECT correction_status,amount,corrected_by,correction_reason FROM expenses WHERE tenant_id=$1 AND correction_status IS NOT NULL ORDER BY correction_status",[id])
    expect(changes.map((v:any)=>v.correction_status)).toEqual(['reversal','reversed'])
    expect(changes.every((x:any)=>x.corrected_by===s.owner)).toBe(true)
    const audit=await S.db.query("SELECT action,actor_id,entity,entity_id,created_at FROM audit_log WHERE tenant_id=$1 ORDER BY created_at",[id])
    const records=await S.db.query("SELECT id,account_id,amount,created_by,expense_date::date::text,journal_entry_id,reference_number,recurring_id FROM expenses WHERE tenant_id=$1 ORDER BY expense_date,id",[id])
    fs.writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-audit.json'),JSON.stringify({audit,records,actor:s.owner}))
    expect(records).toHaveLength(4)
    const [schedule]=await S.db.query("SELECT id FROM recurring_expenses WHERE tenant_id=$1 AND auto_generate=true",[id])
    expect(records.map(x=>x.recurring_id)).toEqual([schedule.id,schedule.id,null,null])
    expect(records.every(x=>x.created_by===s.owner&&x.journal_entry_id)).toBe(true)
    expect(audit.some(x=>x.entity_id===r.id&&x.actor_id===s.owner)).toBe(true)
    await assertBooks(S.db,id)
    fs.writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-source.json'),JSON.stringify({actor:'signed admin',count:list.length,ref:r.ref,id:r.id,amount:25,source:r.journal_entry_id,journal,changes,start,end,payee:r.payee_name,images:1}))
  },135000)
  it('R9 SKU save',async()=>{
    const {s,id,t,tea,milk}=await fixture(0)
    const snapshot=()=>S.db.query("SELECT product_id,quantity_on_hand,quantity_reserved FROM shop_inventory WHERE tenant_id=$1 ORDER BY product_id",[id])
    const before=await snapshot()
    await r5Tour(s,t,'sku9',{tea,milk})
    const after=await snapshot()
    expect(after).toEqual(before)
    const saved=await S.db.query("SELECT id,name,sku,retail_price,cost_price FROM shop_products WHERE tenant_id=$1 ORDER BY name",[id])
    expect(saved.map((x:any)=>x.name)).toEqual(['Milk updated','Tea updated'])
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-sku.json'),JSON.stringify({before,after,saved}))
  },105000)
  it('R9 feedback retry',async()=>{
    const {id}=await fixture(0)
    const {CustomerFeedbackService}=await import('../services/customerFeedbackService.js')
    const api=new CustomerFeedbackService()
    const buyers=[crypto.randomUUID(),crypto.randomUUID()]
    for(const [i,b] of buyers.entries()){
      await S.db.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$2,'Synthetic buyer',$3,'MOBILE')",[b,id,'0300000010'+i])
      await S.db.query("INSERT INTO mobile_customers(id,tenant_id,name,phone) VALUES($1,$2,'Synthetic buyer',$3)",[b,id,'0300000010'+i])
    }
    const requestId=crypto.randomUUID()
    const submit=(buyer:string,notes='one packet',key=requestId)=>api.submitFeedback(id,buyer,{requestId:key,feedbackType:'product_request',overallRating:4,attachmentUrls:['/uploads/feedback/test-only.png'],productRequest:{productName:'Tea',brand:'R9',notes}})
    const lost=await submit(buyers[0])
    const [retry,again]=await Promise.all([submit(buyers[0]),submit(buyers[0])])
    const stats=async()=>(await S.db.query(`SELECT
      (SELECT count(*)::int FROM customer_feedback WHERE tenant_id=$1) feedback,
      (SELECT count(*)::int FROM product_requests WHERE tenant_id=$1) demand,
      (SELECT count(*)::int FROM feedback_ratings WHERE tenant_id=$1) ratings,
      (SELECT count(*)::int FROM feedback_attachments WHERE tenant_id=$1) photos`,[id]))[0]
    const prior=await stats()
    const log=(data:any)=>require('fs').appendFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-retry.jsonl'),JSON.stringify(data)+'\n')
    log({same:retry.id===lost.id&&again.id===lost.id,prior})
    expect(prior).toEqual({feedback:1,demand:1,ratings:1,photos:1})
    expect([retry.id,again.id]).toEqual([lost.id,lost.id])
    await expect(submit(buyers[0],'changed')).rejects.toMatchObject({statusCode:409})
    const alt=await submit(buyers[1])
    expect(alt.id).not.toBe(lost.id)
    await expect(api.getFeedbackById(id,lost.id,buyers[1])).rejects.toMatchObject({statusCode:404})
    const key=crypto.randomUUID()
    const parallel=await Promise.all([submit(buyers[0],'new',key),submit(buyers[0],'new',key)])
    expect(parallel[0].id).toEqual(parallel[1].id)
    await expect(api.submitFeedback(id,buyers[0],{requestId:crypto.randomUUID(),feedbackType:'product_request'})).rejects.toMatchObject({statusCode:400})
    const final=await stats()
    expect(final).toEqual({feedback:3,demand:3,ratings:3,photos:3})
    const demand=(index:number,quantity:number,unit:string,pack='250 g',requestId:string=crypto.randomUUID())=>
        api.submitFeedback(id,buyers[index],{feedbackType:'product_request',requestId,
            productRequest:{productName:'Rice',quantity,unit,pack}})
    for(const [q,u] of [[0,'g'],[-1,'piece'],[1.2,'pack'],[2,''],[1.0001,'L']] as const)
        await expect(demand(0,q,u)).rejects.toMatchObject({statusCode:400})
    const replay=crypto.randomUUID()
    const one=await demand(0,2,'pack','250 g',replay)
    expect((await demand(0,2,'pack','250 g',replay)).id).toBe(one.id)
    await expect(demand(0,3,'pack','250 g',replay)).rejects.toMatchObject({statusCode:409})
    await demand(1,2,'pack')
    await demand(0,2,'pack')
    await demand(0,2,'pack','500 g')
    await demand(0,0.125,'kg')
    const report=await api.getProductRequestAnalytics(id)
    expect(report.topProducts).toEqual(expect.arrayContaining([
      expect.objectContaining({product_name:'Rice',request_count:3,customer_count:2,quantity:6,pack:'250 g',unit:'pack'}),
      expect.objectContaining({product_name:'Rice',request_count:1,quantity:2,pack:'500 g'}),
      expect.objectContaining({product_name:'Rice',request_count:1,quantity:0.125,unit:'kg'}),
      expect.objectContaining({product_name:'Tea',request_count:3,quantity:null})]))
    log({demand:report.topProducts.map(({product_name,quantity,unit,pack,customer_count,request_count}:any)=>
        ({product_name,quantity,unit,pack,customer_count,request_count}))})
    log({collision:409,foreign:404,parallelOne:true,invalidAtomic:true,final})
  })
  it('R9 live streams',async()=>{
    const {s,t}=await fixture(0)
    const pool=S.db.getPool()!
    const trace=(stage:string,data:any={})=>require('fs').appendFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-pool.jsonl'),JSON.stringify({stage,total:pool.totalCount,free:pool.idleCount,held:pool.totalCount-pool.idleCount,waiting:pool.waitingCount,callbacks:[...(pool as any)._clients].reduce((n,c)=>n+c.listenerCount('notification'),0),...data})+'\n')
    const active=new Set<any>(),subs=new Set<string>(),timers=new Set<any>()
    const orig=setInterval,cancel=clearInterval
    vi.spyOn(globalThis,'setInterval').mockImplementation(((fn:any,n:any,...args:any[])=>{
      const handle=orig(fn,n,...args)
      if(n===30000&&/shop\.ts|accounting\.ts|[sS]tream\.ts/.test(new Error().stack||''))timers.add(handle)
      return handle
    }) as any)
    vi.spyOn(globalThis,'clearInterval').mockImplementation(((id:any)=>{timers.delete(id);cancel(id)}) as any)
    let late=0
    const proto=require('node:http').ServerResponse.prototype
    const write=proto.write
    vi.spyOn(proto,'write').mockImplementation(function(this:any,...args:any[]){
      if(this.destroyed&&String(args[0]).startsWith('data:'))late++
      return write.apply(this,args)
    } as any)
    const snap=(stage:string)=>trace(stage,{active:[...active],subs:[...subs],timers:timers.size,late})
    const wrapped=new WeakSet()
    pool.on('acquire',(c:any)=>{
      if(wrapped.has(c))return
      wrapped.add(c)
      const query=c.query
      c.query=function(...args:any[]){
        if(!/^(UN)?LISTEN /.test(args[0]))return query.apply(this,args)
        const sql=args[0],k=c.processID+':'+sql.split(' ')[1]
        active.add(c.processID)
        snap(sql+' start')
        return query.apply(this,args).then((v:any)=>{if(sql.startsWith('UN'))subs.delete(k);else subs.add(k);snap(sql+' finish');return v})
      }
    })
    pool.on('release',(_,c:any)=>{if(active.delete(c.processID))snap('release')})
    pool.on('remove',(c:any)=>{for(const k of subs)if(k.startsWith(c.processID+':'))subs.delete(k);snap('remove')})
    snap('before')
    try{
      await r5Tour(s,t,'live',{})
      const until=Date.now()+3000
      while((pool.totalCount!==pool.idleCount||timers.size)&&Date.now()<until)await new Promise(r=>setTimeout(r,10))
      snap('after')
      expect([pool.totalCount-pool.idleCount,pool.waitingCount,timers.size,subs.size,late]).toEqual([0,0,0,0,0])
      expect((pool as any)._clients.every((c:any)=>!c.listenerCount('notification'))).toBe(true)
    }finally{vi.restoreAllMocks()}
  },90000)
})
