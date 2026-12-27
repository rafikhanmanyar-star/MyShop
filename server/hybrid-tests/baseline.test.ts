import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { createShop, services, purchase, assertBooks, accountNet } from '../services/corrections/test/kit.js';
import { sellLines, terminal, figures } from '../services/corrections/test/saleKit.js';

const env = process.env;
describe.skipIf(!env.GA_TEST_DB)('Group A standalone baseline and native service characterization', () => {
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
  });
  afterAll(async () => { await S?.db.close(); });

  async function fixture() {
    const s = await createShop(S.db,'hybrid');
    const tenant = s.tenantId;
    const sku = await s.product('Synthetic');
    const till = await terminal(S.db,s);
    await purchase(S.procurement,s,[{productId:sku, qty:1, cost:60}]);
    const q = (sql:string,...params:any[]) => S.db.query(sql,params);
    const phone = '+923000000000';
    await q("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$1,'Synthetic',$2,'MOBILE')",tenant,phone);
    const [cust] = await q("INSERT INTO mobile_customers(id,tenant_id,phone,name) VALUES($1,$1,$2,'Synthetic') RETURNING id",tenant,phone);
    return {s,tenant,sku,till,q,phone,cust:cust.id};
  }

  it('physical checkout without enrollment or internet moves one lot and balances books', async ()=>{
    const {s,tenant,sku,till}=await fixture();
    const before=await figures(S.db,s);
    await sellLines(S.shop,s,[[sku,1,100]],{terminalId:till});
    const after=await figures(S.db,s);
    expect([after.onHand-before.onHand,after.cash-before.cash,after.gl.sales-before.gl.sales,after.gl.cogs-before.gl.cogs]).toEqual([-1,100,-100,60]);
    await assertBooks(S.db,tenant);
  });

  for(const scenario of ['full','short','failure'])it('reconciles last-unit delivery and COD '+scenario, async ()=>{
    const {s,tenant,sku,q,cust}=await fixture();
    const [branch]=await q('SELECT id FROM shop_branches WHERE tenant_id=$1',tenant);
    const [o]=await q(`INSERT INTO mobile_orders(tenant_id,customer_id,branch_id,order_number,status,grand_total,subtotal,payment_method)
        VALUES($1,$2,$3,$4,'OutForDelivery',100,100,'COD') RETURNING id`,tenant,cust,branch.id,tenant);
    await q(`INSERT INTO mobile_order_items(tenant_id,order_id,product_id,product_name,product_sku,quantity,unit_price,subtotal)
        VALUES($1,$2,$3,'test','test',1,100,100)`,tenant,o.id,sku);
    await q('UPDATE shop_inventory SET quantity_reserved=1 WHERE tenant_id=$1 AND warehouse_id=$2',tenant,s.warehouseId);
    const [r]=await q("INSERT INTO riders(tenant_id,name,phone_number) VALUES($1,'Synthetic',$2) RETURNING id",tenant,tenant);
    await q("INSERT INTO delivery_orders(tenant_id,order_id,rider_id,status) VALUES($1,$2,$3,'PICKED')",tenant,o.id,r.id);
    const service=(await import('../services/riderDeliveryService.js')).getRiderDeliveryService();
    const m=(await import('../services/mobileOrderService.js')).getMobileOrderService();
    const proof={proofType:'signature',proofData:'Synthetic'};
    const codCollected=scenario==='short'?73.25:100;
    const deliver=()=>service.markDelivered(tenant,r.id,o.id,{...proof,codCollected});
    const counts=async()=> (await q(`SELECT d.status courier,d.cod_collected::float collected,o.payment_status paid,
      o.status, (SELECT count(*)::int FROM journal_entries WHERE source_id=o.id) journals
      FROM delivery_orders d JOIN mobile_orders o ON d.order_id=o.id WHERE o.id=$1`,o.id))[0];
    for(const value of [undefined,-1,NaN,Infinity,0.001])
      await expect(service.markDelivered(tenant,r.id,o.id,{...proof,codCollected:value})).rejects.toThrow(/Explicit COD/);
    await expect(service.markDelivered(tenant,r.id,o.id,{codCollected})).rejects.toThrow(/proof/);
    // An unrelated hold cannot be used as evidence for delivery.
    await expect(deliver()).rejects.toThrow(/reservation unavailable/);
    expect(await counts()).toEqual({courier:'PICKED',collected:null,status:'OutForDelivery',paid:'Unpaid',journals:0});
    await q("INSERT INTO shop_inventory_movements(tenant_id,product_id,warehouse_id,type,quantity,reference_id) VALUES($1,$2,$3,'Reserve',1,$4)",tenant,sku,s.warehouseId,o.id);
    const inventory=async()=> (await q('SELECT quantity_on_hand::float hand,quantity_reserved::float held FROM shop_inventory WHERE tenant_id=$1',tenant))[0];
    // assertBooks models POS invoices and Khata only. Reconcile native mobile
    // receivables, delivery COGS, and physical movements separately from holds.
    const reconcile=async(sold:number,unpaid:number)=>{
      const [counts]=await q(`SELECT
        (SELECT sum(quantity_remaining)::float FROM inventory_batches WHERE tenant_id=$1) batch,
        (SELECT sum(quantity)::float FROM shop_inventory_movements WHERE tenant_id=$1 AND type NOT IN ('Reserve','ReleaseReserve')) physical,
        (SELECT sum(CASE type WHEN 'Reserve' THEN quantity WHEN 'ReleaseReserve' THEN -quantity WHEN 'MobileSale' THEN quantity ELSE 0 END)::float
          FROM shop_inventory_movements WHERE tenant_id=$1) reserved`,tenant);
      expect(counts).toEqual({batch:1-sold,physical:1-sold,reserved:0});
      expect(await q('SELECT journal_entry_id FROM ledger_entries WHERE tenant_id=$1 GROUP BY journal_entry_id HAVING sum(debit)<>sum(credit)',tenant)).toEqual([]);
      for(const [code,net] of [['11201',unpaid],['41001',sold?-100:0],['51001',60*sold],['11301',60*(1-sold)]] as const)
        expect(await accountNet(S.db,tenant,code),code).toBe(net);
    };
    if(scenario==='failure'){
      await service.markFailed(tenant,r.id,o.id,{reason:'No answer'});
      expect(await inventory()).toEqual({hand:1,held:1});
      await expect(deliver()).rejects.toThrow();
      expect(await m.getDeliveryEtaForCustomerOrder(tenant,o.id,cust)).toMatchObject({eta_minutes:null,reason:'not_out_for_delivery'});
      expect(await m.getOrderDetail(tenant,o.id)).toMatchObject({delivery_status:'FAILED',rider_latitude:null});
      await m.updateOrderStatus(tenant,o.id,'Cancelled',s.owner,'shop_user','Physically received and inspected');
      expect(await counts()).toMatchObject({courier:'FAILED',status:'Cancelled',journals:0});
      expect(await inventory()).toEqual({hand:1,held:0});
      await reconcile(0,0);return;
    }
    await q('UPDATE shop_products SET cost_price=99 WHERE id=$1',sku);
    const calls=await Promise.allSettled([deliver(),deliver()]);
    expect(calls.filter(c=>c.status==='fulfilled'),JSON.stringify(calls)).toHaveLength(1);
    expect(await counts()).toEqual({courier:'DELIVERED',collected:codCollected,status:'Delivered',paid:'Unpaid',journals:1});
    expect(await inventory()).toEqual({hand:0,held:0});
    expect(Number((await q('SELECT unit_cost_at_sale FROM mobile_order_items WHERE order_id=$1',o.id))[0].unit_cost_at_sale)).toBe(60);
    expect((await service.getCashSummary(tenant,r.id)).cod_collected_today).toBe(codCollected);
    expect((await service.getDashboardSummary(tenant,r.id)).cod_collected_today).toBe(codCollected);
    const bank=(await S.shop.getBankAccounts(tenant))[0];
    const pay=()=>m.collectPayment(tenant,o.id,bank.id,s.owner);
    if(scenario==='short'){
      await expect(pay()).rejects.toThrow(/discrepancy/);
      await expect(m.collectPaymentKhata(tenant,o.id,s.owner)).rejects.toThrow(/discrepancy/);
      expect(await counts()).toMatchObject({paid:'Unpaid',journals:1});
    }else{
      expect((await Promise.allSettled([pay(),pay()])).filter(c=>c.status==='fulfilled')).toHaveLength(1);
      expect(await counts()).toMatchObject({paid:'Paid',journals:2});
    }
    await reconcile(1,scenario==='short'?100:0);
  });

  it('keeps a linked voice invoice and its single POS reward on delivery and retry', async ()=>{
    const {s,tenant,sku,till,q,cust,phone}=await fixture();
    await q('UPDATE contacts SET contact_no=$1 WHERE id=$2',phone,s.customerId);
    const member=await S.shop.ensureLoyaltyMemberForMobileUser(tenant,{phone,name:'Synthetic'});
    const sale=await sellLines(S.shop,s,[[sku,1,100]],{terminalId:till,customerId:s.customerId});
    const points=async()=>Number((await q('SELECT points_balance FROM shop_loyalty_members WHERE id=$1',member))[0].points_balance);
    expect(await points()).toBe(1);
    const [v]=await q("INSERT INTO voice_orders(tenant_id,order_number,customer_id) VALUES($1,$2,$3) RETURNING id",tenant,tenant,cust);
    const voice=(await import('../services/voiceOrderService.js')).getVoiceOrderService();
    for(let n=0;n<2;n++) await voice.linkInvoice(tenant,v.id,sale,s.owner,{paymentMethod:'SelfCollection'});
    const orders=await q("UPDATE mobile_orders SET status='Packed' WHERE converted_from_voice_order_id=$1 RETURNING id",v.id);
    expect(orders).toHaveLength(1);
    const journalCount=async()=> (await q('SELECT id FROM journal_entries WHERE tenant_id=$1',tenant)).length;
    const count=await journalCount();
    const m=(await import('../services/mobileOrderService.js')).getMobileOrderService();
    await m.updateOrderStatus(tenant,orders[0].id,'Delivered',s.owner);
    expect(await journalCount()).toBe(count);
    expect(await points()).toBe(1);
    expect(await S.shop.awardLoyaltyForMobileOrderDelivered(tenant,orders[0].id)).toMatchObject({awarded:false});
    expect(await points()).toBe(1);
  });
});
