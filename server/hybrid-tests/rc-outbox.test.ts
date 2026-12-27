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
    expect(name).toMatch(/^group_a_(simple|network|cloud)$/);
    expect(env.PGHOST).toBe('127.0.0.1');
    expect(env.PGUSER).toBe('proof_root');
    expect(env.PROOF_DATA_DIR).toMatch(/myshop-hybrid-synth-[a-f0-9]{32}/);
    env.DATABASE_URL = 'postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+name;
    const db = (await import('../services/databaseService.js')).getDatabaseService();
    expect(resolve((await db.query('show data_directory'))[0].data_directory)).toBe(resolve(env.PROOF_DATA_DIR!));
    if(env.MYSHOP_EDITION==='cloud'){
      const client=await db.getPool()!.connect()
      try{
        await client.query('CREATE ROLE myshop_migrator; CREATE ROLE myshop_api; ALTER DATABASE group_a_cloud OWNER TO myshop_migrator; SET ROLE myshop_migrator')
        await (await import('node:module')).createRequire(import.meta.url)('../cloud/migrate.cjs').migrate(client)
      } finally{await client.query('RESET ROLE');client.release()}
    }else await (await import('../scripts/run-migrations.js')).runMigrations();
    S = await services();
    if(env.MYSHOP_EDITION!=='cloud')env.MYSHOP_MODE=env.MYSHOP_EDITION==='simple'?'simple':'network-main';
    env.JWT_SECRET=crypto.randomUUID();if(env.MYSHOP_EDITION==='cloud')Object.assign(env,{MYSHOP_API_HOST:'api.lab.invalid',MYSHOP_CONTROL_HOST:'control.lab.invalid',CF_ACCESS_TEAM_DOMAIN:'fixture.cloudflareaccess.com',CF_ACCESS_AUD:'a'.repeat(64),MYSHOP_API_MODE:'clients'});else env.MYSHOP_HYBRID_ENABLED='true';
    await S.db.query('CREATE SCHEMA IF NOT EXISTS hybrid');
    await S.db.query('CREATE TABLE hybrid.receipts(tenant text,branch text,id uuid,receipt uuid,tenant_id text,shift_id text,actor text,amount bigint CHECK(amount>0), received timestamptz DEFAULT now(), PRIMARY KEY(tenant,branch,receipt))');
  });
  afterAll(async () => { await S?.db.close(); });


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



  it('R12 signed admission and persisted offline replay',async()=>{
    const mode=env.MYSHOP_EDITION!;
    const cloud=mode==='cloud'
    const fs=require('node:fs')
    const log=(data:any)=>fs.appendFileSync(resolve(env.R5_TOUR!,mode+'-admission.jsonl'),JSON.stringify(data)+'\n')
    const first=await fixture(0)
    const {id,s,t,a,tea,milk,card,cash,stats}=first
    const other=cloud?await fixture(0):first
    const device=crypto.randomUUID()
    if(mode==='network')await S.db.query('update shop_terminals set device_id=$2 where id=$1',[t,device])
    const app=(await import('../api/app.js')).createApp()
    const listener=app.listen(0,'127.0.0.1')
    await new Promise<void>(done=>listener.once('listening',done))
    const port=(listener.address() as any).port
    const request=(path:string,token:string,body?:any)=>new Promise<any>((done,fail)=>{
      const req=require('node:http').request({host:'127.0.0.1',port,path:'/api'+path,method:body?'POST':'GET',headers:{host:'api.lab.invalid','content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...(mode==='network'?{'x-myshop-device-id':device}:{})}},(res:any)=>{
        let raw='';res.on('data',(b:any)=>raw+=b);res.on('end',()=>{let value;try{value=JSON.parse(raw)}catch{}done({status:res.statusCode,value})})
      });req.on('error',fail);req.end(body?JSON.stringify(body):undefined)
    })
    const auth=async(actor:string,shop=id)=>{
      const {PASSWORD}=await import('../services/corrections/test/kit.js')
      const result=await request('/auth/login','',{username:actor+'-'+shop,password:PASSWORD,org_id:shop})
      log({actor,shop,login:result.status,role:result.value?.role})
      expect(result.status).toBe(200)
      expect(result.value.token).toBeTruthy()
      return result.value.token
    }
    const snap=async(shop=id)=>{
      const q=(sql:string)=>S.db.query(sql,[shop])
      return {shop,sales:await q("select id,sale_number,grand_total from shop_sales where tenant_id=$1 order by id"),inventory:await q("select product_id,quantity_on_hand from shop_inventory where tenant_id=$1 order by product_id"),journals:await q("select id from journal_entries where tenant_id=$1 order by id"), bank:+await accountNet(S.db,shop,'11102'),drawer:(await (shop===id?stats():other.stats())).expectedCash}
    }
    try{
      const before=await snap()
      const secondBefore=await snap(other.id)
      const owner=await auth('owner')
      const seller=await auth('cash')
      for(const [role,key] of [['owner',owner],['cash',seller]]){
        for(const op of ['','/fixture/preview','/fixture/post','/fixture/decline']){
          const res=await request('/shop/held-sales'+op,key,op?{reason:'unsupported'}:undefined)
          log({role,op:op||'list',status:res.status})
          expect([403,404]).toContain(res.status)
        }
      }
      expect(await snap()).toEqual(before)
      log({before,denied:await snap()})
      if(!cloud)return
      const foreign=await auth('cash',other.id)
      const items=[{productId:milk,quantity:1,unitPrice:180,subtotal:180},{productId:tea,quantity:1,unitPrice:250,subtotal:250}]
      const cases=[false,true].map(reverse=>({items,shiftId:a.id,terminalId:t,subtotal:430,discountTotal:0,taxTotal:0,grandTotal:430,totalPaid:500,changeDue:70,paymentMethod:'Multiple',paymentDetails:reverse?[card(200),cash(300)]:[cash(300),card(200)],saleNumber:'SALE-OFF-'+crypto.randomUUID(),createdAt:new Date().toISOString()}))
      const api=async(shop:string,body:any)=>{
        const result=await request('/shop/sales',shop===id?seller:foreign,body)
        log({shop,path:'sales',number:body.saleNumber,status:result.status,resultId:result.value?.id,code:result.value?.code,reason:result.value?.error?.slice(0,130)})
        return {status:result.status,id:result.value?.id,code:result.value?.code}
      }
      const exercise=(await import('node:module')).createRequire(import.meta.url)('./rc-outbox.cjs')
      await exercise({cases,api,log,id,other:other.id,dir:env.R5_TOUR,checkpoint:async(label:string)=>{
        const row=await snap()
        log({label,row})
        expect(await snap(other.id)).toEqual(secondBefore)
        if(label==='other'||label==='offline')expect(row).toEqual(before)
        else{
          expect(row.sales).toHaveLength(2)
          expect(row.drawer).toBe(460)
          expect(row.bank-before.bank).toBe(400)
          expect(row.inventory.map((i:any)=>Number(i.quantity_on_hand)).sort((a:number,b:number)=>a-b)).toEqual([8,10])
          expect(row.journals.length-before.journals.length).toBe(2)
          await assertBooks(S.db,id)
        }
      }})
      await S.shifts.closeShift(id,a.id,{closingCashActual:460})
      const closed=await snap()
      const duplicate=await api(id,cases[0])
      expect(duplicate.id).toBe(closed.sales.find((r:any)=>r.sale_number===cases[0].saleNumber).id)
      const refusal=await api(id,{...cases[0],saleNumber:'SALE-OFF-'+crypto.randomUUID()})
      expect(refusal.status).toBeGreaterThanOrEqual(400)
      expect(refusal.status).toBe(409)
      expect(refusal.code).toBe('DRAWER_CLOSED')
      expect(await snap()).toEqual(closed)
      log({closed,refusal})
    }finally{listener.closeAllConnections();await new Promise<void>(done=>listener.close(()=>done()))}
  },150000)
})
