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



  function save(name:string,values:any){
    require('fs').appendFileSync(resolve(env.R5_TOUR!,env.MYSHOP_EDITION+'-'+name+'.jsonl'),JSON.stringify(values)+'\n')
  }
  it('11 funding unmapped path and verified links',async()=>{
    const {id,s,bill,stats}=await fixture(0)
    const q=(sql:string,...args:any[])=>S.db.query(sql,[id,...args])
    const service=S.procurement
    const [unmapped]=await q("INSERT INTO accounts(tenant_id,code,name,type,level,is_active) VALUES($1,'98001','Synthetic leaf','Asset',4,true) RETURNING id")
    const linked=await q("SELECT id,account_type,chart_account_id FROM shop_bank_accounts WHERE tenant_id=$1")
    const bank=linked.find((a:any)=>a.id===s.bankId)
    const snapshot=async()=>({
      stock:await q("SELECT product_id,warehouse_id,quantity_on_hand FROM shop_inventory WHERE tenant_id=$1 ORDER BY product_id,warehouse_id"),
      funding:await q("SELECT s.id,s.bank_account_id,s.amount,p.id allocation,p.amount applied,p.purchase_bill_id FROM supplier_payments s LEFT JOIN purchase_bill_payments p ON p.supplier_payment_id=s.id AND p.tenant_id=s.tenant_id WHERE s.tenant_id=$1 ORDER BY s.id,p.id"),
      postings:await q("SELECT j.id,j.reference,SUM(l.debit) debit,SUM(l.credit) credit FROM journal_entries j JOIN ledger_entries l ON l.tenant_id=j.tenant_id AND l.journal_entry_id=j.id WHERE j.tenant_id=$1 GROUP BY j.id,j.reference ORDER BY j.id"),
      books:await q("SELECT account_id,SUM(debit-credit) net FROM ledger_entries WHERE tenant_id=$1 GROUP BY account_id ORDER BY account_id"),
      funds:await q("SELECT id,balance FROM shop_bank_accounts WHERE tenant_id=$1 ORDER BY id"),
      bill:await q("SELECT paid_amount,balance_due FROM purchase_bills WHERE tenant_id=$1 AND id=$2",bill),
      counts:(await q("SELECT (SELECT count(*) FROM supplier_payments WHERE tenant_id=$1) payments,(SELECT count(*) FROM purchase_bill_payments WHERE tenant_id=$1) allocations,(SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals"))[0],
      drawer:(await stats()).expectedCash
    })
    const cases:any[]=[]
    const attempt=async(label:string,input:any,allow=false)=>{
      const before=await snapshot()
      let error=''
      const offer=(await S.accounting.getBankBalances(id)).filter((b:any)=>b.chart_account_id===input.chartAccountId && b.available)
      try{
        await service.recordSupplierPayment(id,{supplierId:s.vendorId,amount:11,paymentDate:new Date().toISOString().slice(0,10),paymentMethod:'Bank',allocations:[{purchaseBillId:bill,amount:11}],...input})
      }catch(e:any){error=e.message}
      const after=await snapshot()
      save('funding',{label,linked,input,before,after,offered:offer.length,error,allow})
      cases.push([label,!error,allow])
      if(error)expect(after).toEqual(before)
      else {
        expect(after.stock).toEqual(before.stock)
        expect(after.drawer).toBe(before.drawer)
        expect(+after.bill[0].balance_due).toBe(+before.bill[0].balance_due-11)
        for(const k of ['payments','allocations','journals'])expect(+after.counts[k]).toBe(+before.counts[k]+1)
        const diff=(a:any[],b:any[])=>a.filter(row=>!b.some(prior=>prior.id===row.id))
        const credits=diff(after.postings,before.postings)
        const payment=diff(after.funding,before.funding)
        expect(credits).toHaveLength(1)
        expect(payment).toHaveLength(1)
        expect(payment[0].purchase_bill_id).toBe(bill)
        expect(payment[0].bank_account_id).toBe(input.bankAccountId)
        expect([credits[0].debit,credits[0].credit,payment[0].amount,payment[0].applied].map(Number)).toEqual([11,11,11,11])
        save('postingIds',{label,credits,payment})
      }
    }
    const oldMode=env.MYSHOP_MODE,oldFlag=env.MYSHOP_HYBRID_ENABLED
    env.MYSHOP_MODE=env.MYSHOP_EDITION==='simple'?'simple':'network-main'
    env.MYSHOP_HYBRID_ENABLED='true'
    try{
      for(const code of ['98001','11399','11180','11181']){
        await q('UPDATE accounts SET code=$2 WHERE tenant_id=$1 AND id=$3',code,unmapped.id)
        await attempt(code,{chartAccountId:unmapped.id})
      }
      await attempt('linked',{chartAccountId:bank.chart_account_id,bankAccountId:s.bankId},true)
      await attempt('missing',{})
      const other=await fixture(0)
      await attempt('foreign',{bankAccountId:other.s.bankId})
      await attempt('stale',{chartAccountId:bank.chart_account_id,bankAccountId:s.cashId})
      await attempt('wrong type',{bankAccountId:s.cashId})
      const selected={chartAccountId:bank.chart_account_id,bankAccountId:s.bankId}
      await q('UPDATE shop_bank_accounts SET is_active=false WHERE tenant_id=$1 AND id=$2',s.bankId)
      await attempt('closed',selected)
      const prior=await snapshot()
      const item=(await q("SELECT id FROM shop_products WHERE tenant_id=$1 LIMIT 1"))[0].id
      await expect(purchase(service,s,[{productId:item,qty:1,cost:60}],{paid:'Paid'})).rejects.toThrow()
      const denied=await snapshot()
      expect(denied).toEqual(prior)
      save('initial',{source:s.bankId,closed:true,prior,denied})
      await q('UPDATE shop_bank_accounts SET is_active=true WHERE tenant_id=$1 AND id=$2',s.bankId)
      await q("UPDATE accounts SET posting_role='inventory' WHERE tenant_id=$1 AND id=$2",bank.chart_account_id)
      await attempt('conflict',selected)
      await q("UPDATE accounts SET posting_role=NULL,is_active=false WHERE tenant_id=$1 AND id=$2",bank.chart_account_id)
      await attempt('inactive',selected)
      await q("UPDATE accounts SET is_active=true WHERE tenant_id=$1 AND id=$2",bank.chart_account_id)
      await q("UPDATE accounts SET parent_account_id=$2 WHERE tenant_id=$1 AND id=$3",bank.chart_account_id,unmapped.id)
      await attempt('parent',selected)
      await q("UPDATE accounts SET parent_account_id=NULL,code='98001' WHERE tenant_id=$1 AND id=$2",unmapped.id)
      const [extra]=await q("INSERT INTO shop_bank_accounts(tenant_id,name,account_type,chart_account_id) VALUES($1,'Duplicate synthetic','Bank',$2) RETURNING id",bank.chart_account_id)
      await attempt('duplicate',selected)
      await q("UPDATE shop_bank_accounts SET chart_account_id=$2,account_type='Wallet' WHERE tenant_id=$1 AND id=$3",unmapped.id,extra.id)
      await attempt('wallet',{chartAccountId:unmapped.id,bankAccountId:extra.id},true)
      await q("UPDATE accounts SET posting_role='bank',code='11399' WHERE tenant_id=$1 AND id=$2",bank.chart_account_id)
      await attempt('mapped alternate',selected,true)
      await q("UPDATE accounts SET posting_role=NULL,code='11102' WHERE tenant_id=$1 AND id=$2",bank.chart_account_id)
      const initial=await snapshot()
      await expect(purchase(service,s,[{productId:(await q("SELECT id FROM shop_products WHERE tenant_id=$1 LIMIT 1"))[0].id,qty:1,cost:60}],{paid:'Paid'})).resolves.toBeTruthy()
      save('initial',{source:s.bankId,closed:false,initial,posted:await snapshot()})
      expect(+(await snapshot()).counts.payments).toBe(+initial.counts.payments+1)
      expect(cases.filter(([,accepted,allow])=>accepted!==allow)).toEqual([])
    }finally{
      if(oldMode===undefined)delete env.MYSHOP_MODE;else env.MYSHOP_MODE=oldMode
      if(oldFlag===undefined)delete env.MYSHOP_HYBRID_ENABLED;else env.MYSHOP_HYBRID_ENABLED=oldFlag
    }
  })
  it('11 taxed bill receipts and owner reversal on the same supplier',async()=>{
    const {s,id}=await fixture(0)
    const q=(sql:string,...args:any[])=>S.db.query(sql,[id,...args])
    const items=[]
    for(let i=0;i<32;i++){
      const productId=await s.product('Pantry '+(100+i),60)
      items.push({productId,quantity:2,unitCost:60,batchNo:'B11-'+i,expiryDate:'2035-12-31',taxAmount:1,subtotal:120})
    }
    const [dates]=await q("SELECT (current_date-1)::text doc,(current_date+29)::text due FROM purchase_bills WHERE tenant_id=$1 limit 1")
    const data={warehouseId:s.warehouseId,supplierId:s.vendorId,userId:s.owner,billNumber:'LAB-11',billDate:dates.doc,dueDate:dates.due,items,subtotal:3840,taxTotal:32,totalAmount:3872,paymentStatus:'Credit' as const}
    const ap=()=>accountNet(S.db,id,'21101')
    const start=await ap()
    const bill=await S.procurement.createPurchaseBill(id,{...data,saveAsDraft:true})
    expect(await ap()).toBe(start)
    await S.procurement.postPurchaseBill(id,bill,data)
    await expect(S.procurement.postPurchaseBill(id,bill,data)).rejects.toThrow()
    await expect(S.procurement.deletePurchaseBill(id,bill)).rejects.toThrow()
    const rows=async()=>({
      source:(await q('SELECT id,bill_number,bill_date::date::text,due_date::date::text,tax_total,total_amount,balance_due,status,created_at FROM purchase_bills WHERE tenant_id=$1 AND id=$2',bill))[0],
      lines:await q('SELECT product_id,quantity,batch_no,tax_amount FROM purchase_bill_items WHERE tenant_id=$1 AND purchase_bill_id=$2 ORDER BY product_id',bill),
      movement:await q('SELECT product_id,warehouse_id,type,quantity,reference_id FROM shop_inventory_movements WHERE tenant_id=$1 AND reference_id=$2 ORDER BY product_id',bill),
      inventory:await q('SELECT product_id,quantity_on_hand FROM shop_inventory WHERE tenant_id=$1 AND product_id IN (SELECT product_id FROM purchase_bill_items WHERE tenant_id=$1 AND purchase_bill_id=$2) ORDER BY product_id',bill),
      journal:await q('SELECT j.reference,j.date::text,j.created_at,l.debit,l.credit,l.account_id FROM journal_entries j JOIN ledger_entries l ON j.id=l.journal_entry_id WHERE j.tenant_id=$1 ORDER BY j.created_at,l.account_id'),
      payable:await ap()
    })
    const posted=await rows()
    save('supplier',{posted})
    expect(posted.payable).toBeCloseTo(start-3872)
    expect(posted.source).toMatchObject({bill_date:dates.doc,due_date:dates.due})
    expect(posted.lines).toHaveLength(32)
    expect(posted.movement).toHaveLength(32)
    for(const [i,line] of posted.lines.entries()){
      expect(posted.movement[i]).toMatchObject({warehouse_id:s.warehouseId,product_id:line.product_id})
      expect(Number(posted.inventory[i].quantity_on_hand)).toBe(2)
      expect(items.find(x=>x.productId===line.product_id)?.batchNo).toBe(line.batch_no)
    }
    const {result}=await correct(S.engine,s,'owner','purchase_bill',bill,'reverse')
    expect(result.status).toBe('applied')
    const reversed=await rows()
    save('supplier',{reversed})
    expect(reversed.payable).toBeCloseTo(start)
    expect(reversed.source.status).toBe('Reversed')
    expect(reversed.lines).toEqual(posted.lines)
    expect(reversed.inventory.every((r:any)=>Number(r.quantity_on_hand)===0)).toBe(true)
    await assertBooks(S.db,id)
  },60000)
  it('11 budget live return and confirmed zero',async()=>{
    const {s,id,t,milk,tea,a}=await fixture(0)
    const b=s.customerId
    await S.db.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from,pos_contact_id) VALUES($1,$2,'Buyer','03000000211','POS',$1)",[b,id])
    await S.db.query("INSERT INTO mobile_customers(id,tenant_id,name,phone,is_verified) VALUES($1,$2,'Buyer','03000000211',true)",[b,id])
    const svc=(await import('../services/budgetService.js')).getBudgetService()
    const date=await (await import('../utils/shopTimezone.js')).tenantTodayYmd(id)
    const [year,month]=date.split('-').map(Number)
    const summary=()=>svc.getMonthlySummary(id,b,month,year)
    expect(await summary()).toBeNull()
    const item={productId:tea,plannedQuantity:9,plannedPrice:250}
    const attempt=async(revision?:string)=>{
      const draft={month,year,type:'Fixed' as const,revision,items:[item,{...item,plannedQuantity:1}],saveOverTarget:true}
      const source=JSON.stringify(draft)
      const read=()=>S.db.query('SELECT b.id,b.updated_at::text,b.total_budget_amount,i.id line,i.product_id,i.planned_quantity FROM budgets b join budget_items i ON i.budget_id=b.id AND b.tenant_id=i.tenant_id WHERE b.tenant_id=$1 AND b.customer_id=$2',[id,b])
      const before=await read()
      for(let retry=0;retry<2;retry++){
        let refused=''
        try{await svc.createOrUpdateBudget(id,b,draft)}catch(e:any){refused=e.message}
        const after=await read()
        save('duplicateBudget',{revision,retry,refused,before,after})
        expect(refused).toMatch(/duplicate|once|repeat/i)
        expect(after).toEqual(before)
        expect(JSON.stringify(draft)).toEqual(source)
      }
    }
    await attempt()
    await svc.createOrUpdateBudget(id,b,{month,year,type:'Fixed',items:[item]})
    await attempt((await S.db.query('SELECT updated_at::text revision FROM budgets WHERE tenant_id=$1 AND customer_id=$2',[id,b]))[0].revision)
    const results:any[]=[]
    const check=async(stage:string,expected:number)=>{
      const row=await summary()
      save('budget',{stage,expected,row})
      results.push([row?.actualAvailable,row?.totalActual,row?.remainingBudget])
    }
    await check('empty',0)
    const ref=await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{customerId:b,shiftId:a.id,terminalId:t})
    await check('posted',430)
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL')
    await check('partial',250)
    await returnLines(S.returns,S.db,s,ref,'CASH',[[tea,1]],'FULL')
    await check('complete',0)
    await check('reload',0)
    const detail=await svc.getBudgetDetail(id,(await summary())!.budgetId)
    expect(detail.actualAvailable).toBe(true)
    expect(detail.items.every((x:any)=>x.actual_amount===0)).toBe(true)
    await S.db.query('UPDATE mobile_customers SET is_verified=false WHERE id=$1',[b])
    expect(await summary()).toMatchObject({actualAvailable:false,remainingBudget:null,totalSaved:null,totalActual:null})
    await S.db.query('UPDATE mobile_customers SET is_verified=true WHERE id=$1',[b])
    const order=crypto.randomUUID()
    const {storageWallClock}=await import('../utils/storageTime.js')
    const {zonedDateTimeToUtc,resolveTenantTimezone}=await import('../utils/shopTimezone.js')
    const first=date.slice(0,7)+'-01'
    const start=zonedDateTimeToUtc(first,'00:00:00',await resolveTenantTimezone(id))
    const before=storageWallClock(new Date(+start-1000))
    const delivered=storageWallClock(new Date(+start+1000))
    await S.db.query("INSERT INTO mobile_orders(id,tenant_id,customer_id,order_number,status,created_at) VALUES($1,$2,$3,'boundary','Pending',$4)",[order,id,b,before])
    await S.db.query("INSERT INTO mobile_order_items(tenant_id,order_id,product_id,product_name,product_sku,unit_price,quantity,subtotal) VALUES($1,$2,$3,'Tea','TEA',250,9,2250)",[id,order,tea])
    expect((await summary())?.totalActual).toBe(0)
    const set=async(status:string,day:string|null)=>S.db.query('UPDATE mobile_orders SET status=$1,delivered_at=$2 WHERE id=$3',[status,day,order])
    await set('Delivered',null)
    expect((await summary())?.remainingBudget).toBeNull()
    await set('Delivered',before)
    expect((await summary())?.totalActual).toBe(0)
    await set('Delivered',delivered)
    for(const value of [2249.99,2250,2250.01]){
      await S.db.query('UPDATE mobile_order_items SET subtotal=$1 WHERE order_id=$2',[value,order])
      await S.db.transaction(async(tx:any)=>{
        for(let i=0;i<2;i++)await svc.updateActualsFromOrder(tx,id,b,[{productId:tea,quantity:9,subtotal:value}])
      })
      const current=await summary()
      const alerts=await svc.getBudgetAlerts(id,b)
      const detail=await svc.getBudgetDetail(id,current!.budgetId)
      expect(current?.totalActual).toBe(value)
      expect(detail.items[0].actual_amount).toBe(value)
      expect(alerts.alerts[0]?.type).toBe(value<2250?'near_limit':value===2250?'reached':'exceeded')
      save('boundary',{current,alerts,amount:detail.items[0].actual_amount,first,before,delivered})
    }
    await set('Cancelled',delivered)
    expect((await summary())?.totalActual).toBe(0)
    const [line]=await S.db.query('UPDATE mobile_order_items SET subtotal=2250 WHERE order_id=$1 RETURNING id',[order])
    const refund=(quantity:number,returnType:'PARTIAL'|'FULL')=>S.returns.createReturn(id,{originalMobileOrderId:order,returnType,refundMethod:'BANK',bankAccountId:s.bankId,userId:s.owner,userRole:'admin',items:[{mobileOrderLineItemId:line.id,quantity,restock:false}]})
    await expect(refund(1,'PARTIAL')).rejects.toThrow(/delivered/i)
    await S.db.query("UPDATE mobile_orders SET payment_status='Paid',grand_total=2250 WHERE id=$1",[order])
    await set('Delivered',delivered)
    const partial=await refund(1,'PARTIAL')
    const net=await summary()
    expect(net?.totalActual).toBe(2000)
    const final=await refund(8,'FULL')
    await expect(refund(8,'FULL')).rejects.toThrow()
    await S.db.transaction(async(tx:any)=>svc.updateActualsFromOrder(tx,id,b,[{productId:tea,quantity:9,subtotal:2250}]))
    const zero=await summary()
    expect(zero?.totalActual).toBe(0)
    save('refund',{partial,net,final,zero})
    const {postedInvoices}=await import('../../mobile/src/services/postedInvoices')
    const doc={id:'a',invoice:'HI-1',dispatch:{ticket:{businessDate:first,sale:'s'}},status:'Delivered',grand_total:430,items:[{amount:43000}],state:'accepted'}
    expect(postedInvoices([doc,doc],month,year)).toBe(430)
    expect(postedInvoices([{...doc,status:'Pending'}],month,year)).toBe(0)
    expect(postedInvoices([doc,{...doc,invoice:'HI-2'}],month,year)).toBeNull()
    expect(postedInvoices([doc],month,year+1)).toBe(0)
    expect(results).toEqual([0,430,250,0,0].map(n=>[true,n,2250-n]))
  })
})
