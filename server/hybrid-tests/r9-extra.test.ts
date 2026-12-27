import {mapSyntheticExpenses} from '../services/corrections/test/kit.js';
import { buildSalePayload } from '../../client/src/components/shop/pos/state/buildSalePayload';
import { replayTenders } from '../services/corrections/saleLines.js';
import { beforeAll, afterAll, describe, it, vi, expect } from 'vitest';
import { resolve } from 'node:path';
import { createShop, services, correct, user, purchase, accountNet, assertBooks } from '../services/corrections/test/kit.js';
import { returnLines, sellLines, terminal } from '../services/corrections/test/saleKit.js';

const env = process.env;
describe.skipIf(!env.GA_TEST_DB||!env.R5_TOUR)('Overnight drawer', () => {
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
      const exercise=(await import('node:module')).createRequire(import.meta.url)('./r9-extra.cjs');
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



  it('R10 schedule end, concurrent retry, access loss, inactive and reactivated heads',async()=>{
    const {s,id}=await fixture(0)
    await mapSyntheticExpenses(S,id)
    const db=S.db, api=S.expenses
    const q=(sql:string,...p:any[])=>db.query(sql,[id,...p])
    const [cat]=await q("SELECT account_id,id FROM expense_categories WHERE tenant_id=$1 AND is_system AND sort_order=2")
    const edit=(cid:string,b:any)=>api.updateCategory(id,cid,b)
    for(const command of [{name:'rename'},{isActive:false},{accountId:cat.account_id}])await expect(edit(cat.id,command)).rejects.toThrow(/System/)
    await edit(cat.id,{hidden:true})
    const today=await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id)
    const params={categoryId:cat.id,amount:31,paymentMethod:'BANK',paymentAccountId:s.bankId,nextRunDate:today,frequency:'monthly',autoGenerate:true,payeeName:'Synthetic payroll'}
    await expect(api.createRecurring(id,params)).rejects.toThrow(/category/)
    await edit(cat.id,{hidden:false})
    const custom=await api.createCategory(id,{name:'Spare Travel',accountId:cat.account_id})
    await edit(custom.id,{isActive:false})
    await expect(api.createCategory(id,{name:'  spare   TRAVEL ',accountId:cat.account_id})).rejects.toThrow()
    await edit(custom.id,{isActive:true})
    const [state]=await q('SELECT is_active FROM expense_categories WHERE tenant_id=$1 AND id=$2',custom.id)
    expect(state.is_active).toBeTruthy()
    const sum=async()=>Number((await q('SELECT balance FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2',s.bankId))[0].balance)
    const start=await sum()
    await expect(api.createExpense(id,{expenseDate:today,accountId:cat.account_id,amount:1,createdBy:s.owner,paymentAccountId:s.bankId,counterCash:{role:'admin'}})).rejects.toThrow(/ambiguous/)
    const schedule=await api.createRecurring(id,params)
    await expect(edit(cat.id,{hidden:true})).rejects.toThrow(/schedules/)
    const {occurrence,following}=await import('../services/expenseSchedule.js')
    const amend=()=>db.transaction((c:any)=>occurrence(c,id,s.owner,{id:schedule.id,action:'future',date:today,amount:37,endDay:today}))
    await amend()
    expect(following('2026-12-31','monthly','2026-12-31')).toBe('2027-01-31')
    const run=()=>api.processDueRecurring(id,today,s.owner,'admin')
    await q("UPDATE users SET is_active=false WHERE tenant_id=$1 AND id=$2",s.owner)
    expect((await run()).created).toBe(0)
    expect(await sum()).toBe(start)
    await q("UPDATE users SET is_active=true WHERE tenant_id=$1 AND id=$2",s.owner)
    const pair=await Promise.all([run(),run()])
    expect(pair[0].created+pair[1].created).toBe(1)
    await expect(amend()).rejects.toThrow(/changed|ended/)
    await expect(api.processDueRecurring(id,following(today,'monthly',today),s.owner,'admin')).rejects.toThrow(/Future posting/)
    const [ended]=await q("SELECT next_run_date>end_day ended FROM recurring_expenses WHERE tenant_id=$1 AND id=$2",schedule.id)
    expect(ended.ended).toBe(true)
    const retry=await run()
    expect(retry.created).toBe(0)
    expect(await sum()).toBe(start-37)
    const entries=await q('SELECT amount,payee_name,journal_entry_id FROM expenses WHERE tenant_id=$1')
    expect(entries).toHaveLength(1)
    expect(entries[0].payee_name).toBe('Synthetic payroll')
    await assertBooks(db,id)
    const audit={today,scheduled:37,after:await sum(),start,created:pair.map(p=>p.created),replayed:retry.created,entries}
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-schedules.json'),JSON.stringify(audit))
  })
  it('R10 reattach after delayed retry and tenant refusal',async()=>{
    const first=await fixture(0), second=await fixture(0)
    const {id,s}=first,db=S.db
    for(const t of [id,second.id])await mapSyntheticExpenses(S,t)
    const {receiptInventory,recordReceipt}=await import('../services/postingRoles.js')
    const key='/uploads/expense/.r8-'+crypto.randomUUID()
    const now=await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id)
    await recordReceipt(db,id,key,s.owner)
    const post=async (shop:typeof first,user:string)=>{
      const [cat]=await db.query('SELECT account_id,id FROM expense_categories WHERE tenant_id=$1 AND is_system AND sort_order=2',[shop.id])
      return S.expenses.createExpense(shop.id,{expenseDate:now,accountId:cat.account_id,categoryId:cat.id,amount:13,paymentAccountId:shop.s.bankId,createdBy:user,counterCash:{role:'admin'},attachmentUrl:key})
    }
    await expect(post(first,first.s.cashier)).rejects.toThrow()
    await expect(post(second,second.s.owner)).rejects.toThrow(/Upload/)
    await db.query("UPDATE expense_receipt_review SET last_activity=now()-interval '42 days' WHERE tenant_id=$1",[id])
    const before=await receiptInventory(db,id)
    expect(before[0].reason).toMatch(/hold-offline/)
    const competing=await Promise.all([recordReceipt(db,id,key,s.owner),post(first,s.owner),recordReceipt(db,id,key,s.owner)])
    const after=await receiptInventory(db,id)
    expect(after).toHaveLength(1)
    expect(after[0].references_found).toBe(1)
    expect(await receiptInventory(db,second.id)).toEqual([])
    await assertBooks(db,id)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-receipts.json'),JSON.stringify({before,after,linkedJournal:competing[1].journalEntryId}))
  })
  it('R10 verified buyer owns POS data independently of phone',async()=>{
    const {s,id,t,milk,tea,a}=await fixture(0)
    const phone='03000000200', guest=crypto.randomUUID(),buyer=s.customerId
    await S.db.query('UPDATE contacts SET contact_no=$2 WHERE tenant_id=$1 AND id=$3',[id,phone,buyer])
    const seed=async(b:string,p:string,pos:boolean)=>{
      await S.db.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from,pos_contact_id) VALUES($1,$2,'Synthetic buyer',$3,$4,$5)",[b,id,p,pos?'POS':'MOBILE',pos?buyer:null])
      await S.db.query("INSERT INTO mobile_customers(id,tenant_id,name,phone,is_verified) VALUES($1,$2,'Synthetic buyer',$3,true)",[b,id,p])
    }
    await seed(guest,phone,false)
    await S.db.query("INSERT INTO shop_loyalty_members(tenant_id,customer_id,card_number,points_balance) VALUES($1,$2,'synthetic',17)",[id,buyer])
    const points=async(b:string)=>(await S.shop.getLoyaltyPointsForMobileCustomer(id,b)).total_points
    const phoneOnly=await points(guest)
    expect(phoneOnly).toBe(0)
    await S.db.query('UPDATE customers SET pos_contact_id=$1 WHERE id=$2',[buyer,guest])
    expect(await points(guest)).toBe(0)
    await seed(buyer,'03000000201',true)
    expect(await points(buyer)).toBe(0)
    await S.db.query('UPDATE customers SET pos_contact_id=NULL WHERE id=$1',[guest])
    expect(await points(buyer)).toBe(17)
    await expect(S.shop.getLoyaltyPointsForMobileCustomer(crypto.randomUUID(),buyer)).rejects.toThrow('Customer not found')
    await S.db.query('UPDATE mobile_customers SET is_verified=false WHERE id=$1',[buyer])
    expect(await points(buyer)).toBe(0)
    await S.db.query('UPDATE mobile_customers SET is_verified=true WHERE id=$1',[buyer])
    const ref=await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:a.id,terminalId:t,customerId:buyer})
    await sellLines(S.shop,s,[[tea,1,250]],{shiftId:a.id,terminalId:t})
    const svc=(await import('../services/budgetService.js')).getBudgetService()
    const [{month,year}]=await S.db.query('SELECT EXTRACT(month from created_at)::int AS "month",EXTRACT(year from created_at)::int AS "year" FROM shop_sales WHERE id=$1',[ref])
    const summary=async(b:string)=>svc.getAutoSuggestedBudget(id,b,month%12+1,year+Number(month===12))
    expect((await summary(guest)).hasData).toBe(false)
    expect((await summary(buyer)).suggestions).toHaveLength(2)
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    const after=(await summary(buyer)).suggestions
    expect(after).toMatchObject([{product_id:tea,last_month_qty:1,last_month_amount:250}])
    expect((await summary(buyer)).suggestions).toEqual(after)
    await svc.createOrUpdateBudget(id,buyer,{month,year,type:'Fixed',items:[{productId:tea,plannedQuantity:1,plannedPrice:250}]})
    const actual=(await svc.getMonthlySummary(id,buyer,month,year))?.totalActual
    expect(actual).toBe(250)
    const linked=await points(buyer)
    expect(await points(buyer)).toBe(linked)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-link.json'),JSON.stringify({phoneOnly,linked,actual,remaining:after.length}))
  })
  it('R10 split replay checks approval role and funding on reconnect',async()=>{
    const {s,id,t,milk,tea,a,card,cash,stats}=await fixture(0)
    const {checkPosSale,grantApproval}=await import('../services/pos/posControls.js')
    const {PASSWORD}=await import('../services/corrections/test/kit.js')
    await S.db.query('INSERT INTO shop_settings(tenant_id,approvals) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET approvals=excluded.approvals',[id,JSON.stringify({priceOverride:true,corrections:true,expenses:false,discountsAbovePct:null})])
    const items=[{productId:milk,quantity:1,unitPrice:180,subtotal:180},{productId:tea,quantity:1,unitPrice:250,subtotal:250}]
    const getApproval=async(approver:string)=>(await grantApproval(id,{items,approver,secret:PASSWORD},s.cashier)).approvalToken
    const seller={role:'pos_cashier',userId:s.cashier,deviceTerminalId:t}
    const queued=JSON.stringify({items,approvalToken:await getApproval(s.accountant),userId:s.cashier,userRole:seller.role,shiftId:a.id,terminalId:t,
      subtotal:430,discountTotal:0,taxTotal:0,grandTotal:430,totalPaid:500,changeDue:70,paymentMethod:'Multiple',
      paymentDetails:[cash(300),card(200)],saleNumber:'SALE-OFF-'+crypto.randomUUID(),createdAt:new Date().toISOString()})
    const run=async(payload:string)=>{
      const {approvalToken,...data}=JSON.parse(payload)
      await checkPosSale(id,{...data,approvalToken},seller)
      return S.shop.createSale(id,data)
    }
    await S.db.query("UPDATE users SET is_active=false WHERE tenant_id=$1 AND id=$2",[id,s.accountant])
    await expect(checkPosSale(id,JSON.parse(queued),seller)).rejects.toMatchObject({code:'APPROVAL_INVALID'})
    const repaired=JSON.stringify({...JSON.parse(queued),approvalToken:await getApproval(s.owner)})
    await S.db.query('UPDATE shop_bank_accounts SET is_active=false WHERE tenant_id=$1 AND id=$2',[id,s.bankId])
    await expect(run(repaired)).rejects.toThrow(/linked/)
    expect((await stats()).expectedCash).toBe(0)
    await S.db.query('UPDATE shop_bank_accounts SET is_active=true WHERE tenant_id=$1 AND id=$2',[id,s.bankId])
    await run(repaired);await run(repaired)
    const final=await stats()
    const data={sales:(await S.db.query('SELECT id FROM shop_sales WHERE tenant_id=$1',[id])).length,expected:final.expectedCash,bank:+await accountNet(S.db,id,'11102')}
    expect(data).toEqual({sales:1,expected:230,bank:200})
    await assertBooks(S.db,id)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-replay.json'),JSON.stringify(data))
  })
  it('R10 reviewed counted stock retries and stale snapshots',async()=>{
    const {s,id,milk}=await fixture(0)
    const site=s.warehouseId
    const act=(x:any,actor=s.owner)=>S.shop.reviewCounts(id,actor,{site,...x})
    const book=()=>act({action:'book'})
    await expect(act({action:'book'},s.cashier)).rejects.toThrow()
    const rows=await book()
    const current=rows.find((x:any)=>x.product===milk)
    expect(current.book).toBe(12)
    const line={...current,lotCounts:[11],reason:'Synthetic recount'}
    const draft=await act({action:'draft',rows:[line]})
    const stale=await act({action:'draft',rows:[line]})
    const confirm=(did:string,actor=s.owner)=>act({action:'confirm',confirmed:true,id:did},actor)
    await expect(confirm(draft.id,s.accountant)).rejects.toThrow()
    const network=env.MYSHOP_EDITION==='network'
    if(network)await expect(confirm(draft.id)).rejects.toThrow(/different/)
    const ready=network?await act({action:'draft',rows:[line]},s.accountant):draft
    const [a,b]=await Promise.all([confirm(ready.id),confirm(ready.id)])
    expect(a.results).toEqual(b.results)
    expect(a.results[0].quantity).toBe(-1)
    await expect(confirm(stale.id)).rejects.toThrow(/changed|different/)
    const refreshed=(await book()).find((x:any)=>x.product===milk)
    expect(refreshed.book).toBe(11)
    const match=await act({action:'draft',rows:[{...refreshed,lotCounts:[11]}]})
    expect((await confirm(match.id)).results[0].status).toBe('matched')
    const incomplete=await act({action:'draft',rows:[refreshed]})
    await expect(confirm(incomplete.id)).rejects.toThrow(/Missing/)
    const movement=await S.db.query("SELECT quantity,reference_id FROM shop_inventory_movements WHERE tenant_id=$1 AND reference_id LIKE 'count-%'",[id])
    expect(movement).toHaveLength(1)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-count.json'),JSON.stringify({network,ready,after:refreshed,movement,review:a.results}))
  })
  it('R10 bill refuses unallocated costs and serializes draft conversion',async()=>{
    const {s,id,milk}=await fixture(0)
    const payload={supplierId:s.vendorId,billNumber:'TEST-R10',billDate:'2026-12-18',warehouseId:s.warehouseId,
      items:[{productId:milk,quantity:1,unitCost:60,subtotal:60,expiryDate:'2099-12-31'}],subtotal:60,taxTotal:0,totalAmount:60,paymentStatus:'Credit' as const,userId:s.owner}
    const stock=async()=>Number((await S.db.query('SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2',[id,milk]))[0].quantity_on_hand)
    const freight={...payload,freight:25}
    await expect(S.procurement.createPurchaseBill(id,freight)).rejects.toThrow(/allocation/i)
    const draft=await S.procurement.createPurchaseBill(id,{...payload,saveAsDraft:true})
    expect(await stock()).toBe(12)
    const convert=()=>S.procurement.postPurchaseBill(id,draft,payload)
    const outcomes=await Promise.allSettled([convert(),convert()])
    expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(await stock()).toBe(13)
    const [saved]=await S.db.query('SELECT warehouse_id,balance_due FROM purchase_bills WHERE tenant_id=$1 AND id=$2',[id,draft])
    expect(saved.warehouse_id).toBe(s.warehouseId)
    expect(+saved.balance_due).toBe(60)
    await assertBooks(S.db,id)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-bill.json'),JSON.stringify({draft,stock:await stock(),saved,attempts:outcomes.map(x=>x.status)}))
  })
  it('R10 approved expense roles, recurrence, protected accounts and review inventory', async()=>{
    const {s,id,sale,cash}=await fixture(0)
    await mapSyntheticExpenses(S,id)
    await sale([cash(430)])
    const db=S.db
    const q=(sql:string,...params:any[])=>db.query(sql,[id,...params])
    const [cat]=await q("SELECT account_id,id FROM expense_categories WHERE tenant_id=$1 AND is_system AND sort_order=2")
    const [cost]=await q("SELECT id FROM accounts WHERE tenant_id=$1 AND code='51001'")
    await q("UPDATE accounts SET posting_role='inventory_cost',control_protected=true,posting_review='synthetic-R10' WHERE tenant_id=$1 AND id=$2",cost.id)
    const base={expenseDate:await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id),accountId:cat.account_id,categoryId:cat.id,amount:11,paymentAccountId:s.bankId,createdBy:s.owner,counterCash:{role:'admin'}}
    const post=(x={})=>S.expenses.createExpense(id,{...base,...x})
    const snap=()=>q("SELECT (SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals,(SELECT count(*) FROM expenses WHERE tenant_id=$1) expenses, (SELECT sum(balance) FROM shop_bank_accounts WHERE tenant_id=$1) funding")
    const before=await snap()
    for(const x of [{accountId:cost.id},{accountId:s.bankId},{categoryId:crypto.randomUUID()},{createdBy:s.cashier},{accountId:crypto.randomUUID()}])await expect(post(x)).rejects.toThrow()
    await q("UPDATE accounts SET posting_review=NULL WHERE tenant_id=$1 AND id=$2",cat.account_id)
    await expect(post()).rejects.toThrow(/approved/)
    await q("UPDATE accounts SET posting_review='synthetic-R10' WHERE tenant_id=$1 AND id=$2",cat.account_id)
    expect(await snap()).toEqual(before)
    const listed=await S.accounting.getAccountsWithBalances(id)
    expect(listed.find((a:any)=>a.id===cost.id).expense_eligible).toBeFalsy()
    expect(listed.find((a:any)=>a.id===cat.account_id).expense_eligible).toBe(true)
    await expect(S.accounting.updateAccount(id,cost.id,{isActive:false})).rejects.toThrow()
    await expect(S.accounting.deleteAccount(id,cost.id)).rejects.toThrow()
    await expect(S.expenses.updateCategory(id,cat.id,{name:'Rewrite'})).rejects.toThrow()
    await expect(S.expenses.createCategory(id,{name:'Cost',accountId:cost.id})).rejects.toThrow()
    const {receiptInventory,recordReceipt}=await import('../services/postingRoles.js')
    const key='/uploads/expense/.r8-'+crypto.randomUUID()
    await Promise.all([recordReceipt(db,id,key,s.owner),recordReceipt(db,id,key,s.owner)])
    await q("UPDATE expense_receipt_review SET last_activity=now()-interval '31 days' WHERE tenant_id=$1")
    const review=()=>receiptInventory(db,id)
    expect((await review())[0].reason).toMatch(/offline/)
    expect(await receiptInventory(db,crypto.randomUUID())).toEqual([])
    await expect(post({createdBy:s.cashier,attachmentUrl:key})).rejects.toThrow()
    const expense=await post({attachmentUrl:key})
    expect((await review())[0]).toMatchObject({reason:'linked',references_found:1})
    const {following,occurrence}=await import('../services/expenseSchedule.js')
    expect(following('2024-02-29','yearly','2024-02-29')).toBe('2025-02-28')
    expect(following('2027-02-28','yearly','2024-02-29')).toBe('2028-02-29')
    expect(following('2026-02-28','monthly','2026-01-31')).toBe('2026-03-31')
    const rem=await S.expenses.createRecurring(id,{categoryId:cat.id,amount:24,nextRunDate:'2024-01-31',frequency:'monthly'})
    const find=async()=>(await S.expenses.listRecurring(id)).find(r=>r.id===rem.id)
    expect((await find()).autoGenerate).toBe(false)
    const action=(opts:object)=>db.transaction(async c=>occurrence(c,id,s.owner,{id:rem.id,date:'2024-01-31',...opts}))
    await expect(action({action:'skip'})).rejects.toThrow()
    await action({action:'edit',amount:45})
    expect((await find()).amount).toBe(45)
    await action({action:'skip',reason:'Synthetic skip'})
    await expect(action({action:'skip',reason:'Duplicate'})).rejects.toThrow()
    expect(await find()).toMatchObject({nextRunDate:'2024-02-29',amount:24})
    expect(+(await snap())[0].journals).toBe(+before[0].journals+1)
    await assertBooks(db,id)
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-roles.json'),JSON.stringify({tenant:id,protected:listed.filter((a:any)=>!a.structural_editable).map((a:any)=>a.id),account:cat.account_id,cost:cost.id,expense,inventory:(await review())[0].reason,controls:'denials unchanged, one journal, no skipped charge'}))
  },90000)
  it('R9 accounting monthly journey',async()=>{
    const {s,id,t,cash,card,a,tea,milk}=await fixture(0)
    await S.db.query('CREATE TABLE IF NOT EXISTS hybrid.mapping(tenant text,branch text,local_tenant text,local_branch text)')
    await S.db.query('CREATE TABLE IF NOT EXISTS hybrid.dispatch(tenant text,branch text,id uuid,ticket jsonb,stage text)')
    await S.db.query('CREATE TABLE IF NOT EXISTS hybrid.orders(tenant text,branch text,id uuid,customer text,request jsonb)')
    const [{branch_id:branchId}]=await S.db.query('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',[id,t])
    const ref=await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{branchId,shiftId:a.id,terminalId:t,pay:[cash(300),card(200)]})
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    await mapSyntheticExpenses(S,id)
    const acc=await S.accounting.getOrCreateAccountByCode(id,'61002','Rent','Expense')
    const today=new Date().toISOString().slice(0,10)
    await S.expenses.createExpense(id,{expenseDate:today,accountId:acc,amount:35,paymentAccountId:s.bankId,description:'R9 synthetic rent',createdBy:s.owner})
    const db=()=>S.db.query("SELECT id,amount,account_id,created_by,journal_entry_id FROM expenses WHERE tenant_id=$1",[id])
    const before=await db()
    expect(before).toHaveLength(1)
    const [bank]=await S.db.query("SELECT chart_account_id FROM shop_bank_accounts WHERE id=$1 AND tenant_id=$2",[s.bankId,id])
    await r5Tour(s,t,'accounting',{ref,today,bank:bank.chart_account_id})
    expect(await db()).toEqual(before)
    await assertBooks(S.db,id)
  },115000)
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
  },135000)
  it('R10 saved physical count through Adjustments',async()=>{
    const {s,id,t}=await fixture(0)
    const state=()=>S.db.query("SELECT product_id,quantity_on_hand,quantity_reserved FROM shop_inventory WHERE tenant_id=$1 ORDER BY product_id",[id])
    const original=await state()
    await r5Tour(s,t,'count10',{site:[s.warehouseId]})
    const records=await S.db.query("SELECT approved_by,prepared_by,lines,results FROM shop_count_reviews WHERE tenant_id=$1 AND reviewed_at IS NOT NULL",[id])
    expect(records).toHaveLength(1)
    expect(records[0].lines).toHaveLength(2)
    expect(records[0].results).toHaveLength(2)
    expect(await state()).toEqual(original)
    await assertBooks(S.db,id)
  },90000)
  it('R9 signed purchases from bill through valuation',async()=>{
    const {s,id,t,stats}=await fixture(0)
    const snapshot=()=>S.db.query("SELECT product_id,quantity_on_hand,quantity_reserved FROM shop_inventory WHERE tenant_id=$1 ORDER BY product_id",[id])
    const original=await snapshot()
    await r5Tour(s,t,'purchases',{})
    const stored=await snapshot()
    expect(original).toEqual(stored)
    expect(stored.map((r:any)=>Number(r.quantity_on_hand)).sort()).toEqual([10,12])
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-quantities.json'),JSON.stringify({original,stored}))
  },145000)
  it('R9 end source Back',async()=>{
    const {s,id,t,sale,cash,card,milk}=await fixture(0)
    const ref=await sale([cash(300),card(200)])
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    const [source]=await S.db.query('SELECT reference FROM journal_entries WHERE tenant_id=$1 and source_id=$2',[id,ref])
    expect(source?.reference).toBeTruthy()
    const q=(sql:string)=>S.db.query(sql,[id])
    const stamp=new Date().toISOString()
    for(let first=1;first<=701;first+=200)await q(`WITH seeded AS (
      INSERT INTO journal_entries(tenant_id,date,reference,description,status,source_module,created_at)
      SELECT $1,current_date,'000-'||lpad(n::text,5,'0'),'Synthetic equal time','Posted','Manual','${stamp}'
      FROM generate_series(${first},${Math.min(first+199,701)}) n RETURNING id
    ),ac AS (SELECT id,row_number() OVER (ORDER BY id) n FROM accounts WHERE tenant_id=$1 ORDER BY id LIMIT 2)
    INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit)
    SELECT $1,seeded.id,ac.id,(ac.n=1)::int,(ac.n=2)::int FROM seeded CROSS JOIN ac`)
    await r5Tour(s,t,'follow',{ref,source:source.reference})
  },150000)
  it('R9 orphan inspection',async()=>{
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
      await r5Tour(s,t,'abandon',{},async(phase?:string)=>{ if(phase==='created'){expect(await balance()).toBe(start-25);return}
        expect(await rows()).toHaveLength(0)
        expect(await balance()).toEqual(start)
      })
    }finally{mock.mockRestore()}
    const left=fs.readdirSync(resolve(dir,'uploads/expense'))
    const after=await balance()
    const inventory=await (await import('../services/postingRoles.js')).receiptInventory(S.db,id)
    expect(inventory).toHaveLength(1);expect(inventory[0].reason).toBe('hold-recent');expect(inventory[0].references_found).toBe(0)
    const count=(await rows()).length
    require('fs').writeFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-unreferenced.json'),JSON.stringify({inventory,after,start,count,unreferenced:left.length,allHidden:left.every(f=>f.startsWith('.r8-'))}))
    expect(count).toBe(0)
    expect(after).toBe(start)
    expect(left.every(f=>f.startsWith('.r8-'))).toBe(true)
  },90000)
  it('R9 signed supplier and expense funds',async()=>{
    const {s,id,t,a,sale,cash}=await fixture(0)
    const simple=env.MYSHOP_EDITION==='simple'
    await mapSyntheticExpenses(S,id)
    await sale([cash(430)])
    const day=(await import('../services/dayService.js')).getDayService()
    const actor={id:s.owner,role:'admin'}
    let active=a.id
    if(simple){
      await S.db.query('CREATE TABLE IF NOT EXISTS hybrid.mapping(tenant text,branch text,local_tenant text,local_branch text)')
      await S.db.query('CREATE TABLE IF NOT EXISTS hybrid.dispatch(tenant text,branch text,id uuid,ticket jsonb,stage text)')
      await S.shifts.closeShift(id,a.id,{closingCashActual:430})
      await day.transfer(id,actor,{amount:200,kind:'to_safe',note:'Synthetic transfer'})
      active=(await day.open(id,actor,{openingCash:230})).day.id
    }
    const q=(sql:string)=>S.db.query(sql,[id])
    const read=async(label:string)=>{
      const [b]=await q('SELECT count(*) n,sum(amount) total from supplier_payments where tenant_id=$1')
      const [e]=await q('SELECT count(*) n,sum(amount) total from expenses where tenant_id=$1')
      const [bill]=await q('SELECT paid_amount,balance_due from purchase_bills where tenant_id=$1')
      const source=await q("SELECT p.id,p.amount,p.bank_account_id,p.payment_date,p.notes,b.purchase_bill_id,b.amount as applied FROM supplier_payments p JOIN purchase_bill_payments b ON b.tenant_id=p.tenant_id and b.supplier_payment_id=p.id where p.tenant_id=$1 order by p.created_at,p.id")
      const lines=await q("SELECT j.id,j.source_id,j.reference,a.code,l.debit,l.credit FROM journal_entries j JOIN ledger_entries l ON j.tenant_id=l.tenant_id AND j.id=l.journal_entry_id JOIN accounts a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE j.tenant_id=$1 ORDER BY j.created_at,j.id,a.code")
      const inventory=await q("SELECT product_id,quantity_on_hand FROM shop_inventory WHERE tenant_id=$1 ORDER BY product_id")
      expect(source).toHaveLength(+b.n)
      for(const row of source)expect([+row.amount,+row.applied]).toEqual([15,15])
      const res={label,source,lines,inventory,paid:+bill.paid_amount,unpaid:+bill.balance_due,expenses:+e.total,countExpenses:+e.n,payments:+b.total,countPayments:+b.n,
        drawer:+(await S.shifts.getShiftStats(id,active)).expectedCash,cash:+await accountNet(S.db,id,'11101'),bank:+await accountNet(S.db,id,'11102'),safe:simple?+await accountNet(S.db,id,'11106'):0}
      require('fs').appendFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-funds.jsonl'),JSON.stringify(res)+'\n')
      return res
    }
    let previous=await read('before')
    await r5Tour(s,t,'funds',{active},async(label:string)=>{
      const current=await read(label)
      const [op,key]=label.split('-')
      const value=op==='expense'?11:15
      for(const code of ['bank','cash','safe'])expect(previous[code]-current[code],label+' '+code).toBe(code===key?value:0)
      if(simple)expect(previous.drawer-current.drawer).toBe(key==='cash'?value:0)
      expect(current.inventory).toEqual(previous.inventory)
      const diff=current.lines.filter((l:any)=>!previous.lines.some((r:any)=>r.id===l.id))
      expect(new Set(diff.map((l:any)=>l.id)).size).toBe(1)
      const net=new Map<string,number>()
      for(const row of diff)net.set(row.code,(net.get(row.code)??0)+Number(row.debit)-Number(row.credit))
      expect([...net.values()].filter(Boolean).sort((a,b)=>a-b)).toEqual([-value,value])
      expect(net.get(({cash:'11101',bank:'11102',safe:'11106'} as any)[key])).toBe(-value)
      if(key==='safe')expect(net.get('11101')??0).toBe(0)
      const debit=diff.reduce((n:number,l:any)=>n+Number(l.debit),0)
      expect(debit).toBe(diff.reduce((n:number,l:any)=>n+Number(l.credit),0))
      expect(debit).toBe(value+(key==='safe' && diff.length===4?value:0))
      expect(current.paid).toBe(current.payments)
      expect(current.unpaid).toBe(2020-current.paid)
      expect(current.countExpenses*11).toBe(current.expenses)
      expect(current.countPayments*15).toBe(current.payments)
      previous=current
    })
    expect(previous.countPayments).toBe(simple?3:2)
    expect(previous.countExpenses).toBe(simple?3:2)
    await assertBooks(S.db,id)
  },145000)
})
