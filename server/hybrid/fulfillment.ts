import { notifyDailyReportUpdated } from '../services/dailyReportNotify.js';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {check,scoped} from './store.js';
import {canPostEvidence,money,type Posting} from './dispatch.js';
import {enqueue} from './queue.js';
import {identifier} from './quote.js';
import type {Local} from './orders.js';
import {deductInventoryFefo} from '../services/inventoryBatchService.js';
import {fetchUnitCostForProduct} from '../utils/productUnitCost.js';
import {resolveCounterDrawer} from '../services/cashDrawer.js';
import {COA} from '../constants/accountCodes.js';
import {storageWallClock} from '../utils/storageTime.js';

const adapter=(c:PoolClient)=>({query:async(sql:string,args:any[]) => (await c.query(sql,args)).rows});
const units=(n:number)=>Math.round(n*10000);
const day=(instant:number,zone:string)=>new Intl.DateTimeFormat('sv-SE',{timeZone:zone,dateStyle:'short'}).format(instant);
async function openDate(c:PoolClient,key:string[],instant:number,zone:string){
  const date=day(instant,zone);
  const r=await c.query(`SELECT FROM hybrid.posting WHERE tenant=$1 AND branch=$2 AND day=$3
    AND NOT closed AND btrim(approved_by)<>'' FOR SHARE`,[...key,date]);
  check(r.rowCount===1,'accountant review required');
  return date;
}
async function journal(c:PoolClient,p:Posting,at:number,reference:string,source:string,entries:[string,number][]){
  check(entries.reduce((n,[,v])=>n+v,0)===0,'unbalanced');
  const [j]=(await c.query(`INSERT INTO journal_entries(tenant_id,date,reference,description,source_module,source_id,status)
    VALUES($1,$2,$3,$3,'Hybrid',$4,'Posted') RETURNING id`,[p.tenant,storageWallClock(new Date(at)),reference,source])).rows;
  for(const [code,value] of entries){
    if(!value)continue;
    check(money(Math.abs(value)),'entry amount');
    const r=await c.query(`INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit)
      SELECT $1,$2,id,$4,$5 FROM accounts WHERE tenant_id=$1 AND code=$3 AND is_active`,
      [p.tenant,j.id,code,Math.max(0,value)/100,Math.max(0,-value)/100]);
    check(r.rowCount===1,'account mapping');
  }
}

async function pickup(c:PoolClient,p:Posting,key:string[],row:any,actor:string){
  const db=adapter(c),warehouse=row.request.warehouse;
  const holds=await c.query(`UPDATE hybrid.holds SET released=clock_timestamp()
    WHERE tenant=$1 AND branch=$2 AND id=$3 AND released IS NULL RETURNING *`,key);
  const lines=row.request.quote.allocation;
  check(holds.rowCount&&holds.rowCount===lines.length,'reservation');
  for(const h of holds.rows.sort((a,b)=>a.product.localeCompare(b.product))){
    check(h.warehouse===warehouse&&lines.some((l:any)=>l.id===h.product&&l.base===h.quantity),'stock mapping');
    const qty=Number(h.quantity);
    const fefo=await deductInventoryFefo(db,p.tenant,h.product,warehouse,qty,row.id);
    const cost=fefo.weightedUnitCost??await fetchUnitCostForProduct(db,p.tenant,h.product);
    const lots=fefo.lines.length?fefo.lines:[{batchId:null,qty,unitCost:cost}];
    for(const l of lots)await c.query(`INSERT INTO hybrid.custody(tenant,branch,id,product,warehouse,batch,quantity,cost)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[...key,h.product,warehouse,l.batchId,l.qty,l.unitCost]);
    const [inv]=(await c.query('SELECT quantity_on_hand>=quantity_reserved ok FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3',[p.tenant,h.product,warehouse])).rows;
    check(inv?.ok,'reserved inventory');
    await movement(c,p,h.product,warehouse,-qty,cost,row.id,actor);
  }
}
async function movement(c:PoolClient,p:Posting,product:string,warehouse:string,qty:number,cost:number,id:string,actor:string){
  await c.query(`INSERT INTO shop_inventory_movements(tenant_id,product_id,warehouse_id,type,quantity,reference_id,user_id,unit_cost,total_cost)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[p.tenant,product,warehouse,qty<0?'Hybrid pickup':'Hybrid return',qty,id,actor,cost,Math.abs(qty)*cost]);
}
async function inspect(c:PoolClient,p:Posting,key:string[],actor:string,decisions:any){
  const lots=(await c.query('SELECT * FROM hybrid.custody WHERE tenant=$1 AND branch=$2 AND id=$3 FOR UPDATE',key)).rows;
  check(lots.length&&lots.length===Object.keys(decisions).length,'inspection');
  for(const l of lots){
    const disposition=decisions[l.lot];
    check(!l.inspection&&['sellable','damaged','rejected','missing'].includes(disposition),'disposition');
    await c.query('UPDATE hybrid.custody SET inspection=$5,inspector=$6 WHERE tenant=$1 AND branch=$2 AND id=$3 AND lot=$4',
      [...key,l.lot,disposition,actor]);
    if(disposition!=='sellable')continue;
    const params=[p.tenant,l.product,l.warehouse,l.quantity];
    const r=await c.query(`UPDATE shop_inventory SET quantity_on_hand=quantity_on_hand+$4,updated_at=now()
      WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3`,params);
    check(r.rowCount===1,'original warehouse');
    if(l.batch){
      const b=await c.query(`UPDATE inventory_batches SET quantity_remaining=quantity_remaining+$4,updated_at=now()
        WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3 AND id=$5 AND (expiry_date IS NULL OR expiry_date>=current_date)`,[...params,l.batch]);
      check(b.rowCount===1,'original batch');
    }else check(!(await c.query('SELECT FROM inventory_batches WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3',params.slice(0,3))).rowCount,'batch review');
    await movement(c,p,l.product,l.warehouse,Number(l.quantity),Number(l.cost),key[2],actor);
  }
}
async function invoice(c:PoolClient,p:Posting,key:string[],row:any,d:any,zone:string){
  const {occurred,received,collected,verified}=d.proof;
  check(verified===true&&money(collected),'verified collection');
  const businessDate=await openDate(c,key.slice(0,2),occurred,zone);
  const lines=row.accepted_lines,amount=row.request.quote.subtotal;
  const tax=lines.reduce((n:number,l:any)=>n+l.tax,0);
  const discount=lines.reduce((n:number,l:any)=>n+Math.round(l.discountAmount*100),0);
  check(lines.reduce((n:number,l:any)=>n+l.amount,0)===amount&&amount>0,'terms');
  const number='HI-'+d.assignment;
  const [sale]=(await c.query(`INSERT INTO shop_sales(tenant_id,branch_id,sale_number,subtotal,tax_total,discount_total,
    grand_total,total_paid,payment_method,payment_details,created_at,barcode_value)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'Hybrid COD',$9,$10,$3) RETURNING id`,
    [p.tenant,p.branch,number,(amount-tax+discount)/100,tax/100,discount/100,amount/100,Math.min(collected,amount)/100,
      {order:row.id,assignment:d.assignment,challan:d.ticket.challan,collected},storageWallClock(new Date(occurred))])).rows;
  const lots=(await c.query('SELECT * FROM hybrid.custody WHERE tenant=$1 AND branch=$2 AND id=$3 ORDER BY lot FOR UPDATE',key)).rows;
  let costSum=0;
  for(const lot of lots)lot.left=units(Number(lot.quantity));
  for(const l of lines){
    const qty=units(l.quantity*l.ratio);
    let remaining=qty,cost=0;
    const used=[];
    for(const lot of lots){
      if(lot.product!==l.id||!lot.left||!remaining)continue;
      const n=Math.min(remaining,lot.left);
      remaining-=n;lot.left-=n;
      cost+=n*Number(lot.cost);
      if(lot.batch)used.push({lot,n});
    }
    check(qty>0&&remaining===0,'allocation');
    costSum+=cost;
    const [item]=(await c.query(`INSERT INTO shop_sale_items(tenant_id,sale_id,product_id,quantity,unit_price,tax_amount,
      discount_amount,subtotal,unit_cost_at_sale) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [p.tenant,sale.id,l.id,qty/10000,l.unitPrice/l.ratio,l.tax/100,l.discountAmount,l.amount/100,cost/qty])).rows;
    for(const {lot,n} of used)await c.query(`INSERT INTO sale_batch_allocations(tenant_id,sale_item_id,batch_id,warehouse_id,quantity,unit_cost)
      VALUES($1,$2,$3,$4,$5,$6)`,[p.tenant,item.id,lot.batch,lot.warehouse,n/10000,lot.cost]);
  }
  check(lots.every(l=>!l.left),'unused lot');
  const cost=Math.round(costSum/100);
  await journal(c,p,occurred,number,sale.id,[[p.cashCode,collected],[p.differenceCode,amount-collected],
    [COA.RETAIL_SALES,tax-amount],[COA.TAX_PAYABLE,-tax],[COA.COST_OF_GOODS_SOLD,cost],[COA.MERCHANDISE_INVENTORY,-cost]]);
  return {invoice:number,sale:sale.id,businessDate,tax,discount,posted:Date.now(),delivered:occurred,received,
    collected,difference:amount-collected};
}

// Only the local POS session performs stock and financial effects. Drop to the
// scoped bridge role before touching the transport log, even during recovery.
export async function fulfill(o:Local,id:string,input:any,actor:string,role:string){
  const p=o.posting,s=o.binding;
  check(p&&identifier(id),'local POS');
  const c=await p.pos.connect(),key=[s.tenant,s.branch,id];
  try{
    await c.query('BEGIN');
    await c.query("SELECT set_config('bridge.tenant',$1,true),set_config('bridge.branch',$2,true)",key.slice(0,2));
    const [site]=(await c.query(`SELECT i.epoch,i.paused FROM hybrid.site i JOIN hybrid.mapping m USING(tenant,branch)
      WHERE tenant=$1 AND branch=$2 AND installation=$3 AND status='active' AND NOT review
      AND m.local_tenant=$4 AND m.local_branch=$5 FOR NO KEY UPDATE OF i`,[s.tenant,s.branch,s.installation,p.tenant,p.branch])).rows;
    check(site&&site.epoch===p.epoch()&&site.epoch!=='unavailable','binding');
    const [row]=(await c.query('SELECT * FROM hybrid.orders WHERE tenant=$1 AND branch=$2 AND id=$3 FOR UPDATE',key)).rows;
    check(row?.state==='accepted'&&row.accepted_lines,'order');
    const [d]=(await c.query('SELECT * FROM hybrid.dispatch WHERE tenant=$1 AND branch=$2 AND id=$3 FOR UPDATE',key)).rows;
    const {action,assignment,rider}=input;
    let stage=d?.stage,ticket=d?.ticket??{},publish=true;
    if(action==='assign'){
      if(row.request.contact)check(row.request.contact.riders.some((r:{id:string})=>r.id===rider),'assigned rider');
      const reassign=d?.stage==='assigned'&&row.reason==='Rider declined'&&d.assignment!==assignment;
      check(!site.paused&&o.enabled()&&(!d||reassign)&&identifier(assignment)&&typeof rider==='string'&&/^[\w-]{1,96}$/.test(rider),'assignment');
      stage='assigned';
      ticket={assignedAt:Date.now()};
      if(reassign){
        await c.query("UPDATE hybrid.dispatch SET assignment=$4,rider=$5,updated=now() WHERE tenant=$1 AND branch=$2 AND id=$3",[...key,assignment,rider]);
        await c.query("UPDATE hybrid.orders SET reason=NULL WHERE tenant=$1 AND branch=$2 AND id=$3",key);
      }else await c.query('INSERT INTO hybrid.dispatch(tenant,branch,id,assignment,rider,stage) VALUES($1,$2,$3,$4,$5,$6)',[...key,assignment,rider,stage]);
      await c.query('UPDATE hybrid.dispatch SET ticket=$4 WHERE tenant=$1 AND branch=$2 AND id=$3',[...key,ticket]);
    }else{
      check(d&&d.assignment===assignment,'assignment');
      if(action==='pickup'){
        check(stage==='authorized'&&!d.proof&&row.request.warehouse===o.warehouse&&input.confirmed===true,'authorized pickup');
        await pickup(c,p,key,row,actor);
        ticket={...ticket,challan:'HC-'+assignment,picked:Date.now()};
        stage='transit';
      }else if(action==='post'){
        check(stage==='transit'&&d.proof,'pending');
        const now=Date.now();
        // A slow POS retains the proof for postPending. Never open tomorrow early.
        check(canPostEvidence(ticket,d.proof,now)&&day(d.proof.occurred,o.schedule.zone)<=day(now,o.schedule.zone),'clock review');
        if(d.proof.result==='failed'){
          stage='failed';
          ticket={...ticket,failed:d.proof.occurred,held:d.proof.collected};
        }else{
          Object.assign(ticket,await invoice(c,p,key,row,d,o.schedule.zone));
          stage='invoiced';
        }
      }else if(action==='inspect'){
        check(stage==='failed'&&input.confirmed===true,'physical inspection');
        await inspect(c,p,key,actor,input.lots);
        stage='inspected';
      }else{
        const {receipt,amount,prior}=input;
        check(action==='cash'&&['invoiced','failed','inspected'].includes(stage)&&identifier(receipt)&&money(amount)&&amount>0&&
          prior===(ticket.handed??0)&&amount+prior<=d.proof.collected,'cash evidence');
        const now=Date.now();
        await openDate(c,key.slice(0,2),now,o.schedule.zone);
        const drawer=await resolveCounterDrawer(adapter(c),p.tenant,actor,role,null,'receipt');
        const branch=await c.query('SELECT FROM shop_terminals WHERE tenant_id=$1 AND id=$2 AND branch_id=$3',[p.tenant,drawer.terminal_id,p.branch]);
        check(branch.rowCount||(!drawer.terminal_id&&process.env.MYSHOP_EDITION==='simple'),'drawer branch');
        await postRiderReceipt(c,p,key,receipt,drawer.id,actor,amount,stage,now);
        ticket.handed=prior+amount;
        publish=false;
      }
      await c.query('UPDATE hybrid.dispatch SET stage=$4,ticket=$5,updated=now() WHERE tenant=$1 AND branch=$2 AND id=$3',[...key,stage,ticket]);
    }
    await c.query(`INSERT INTO hybrid.audit(tenant,branch,installation,generation,actor,action)
      SELECT tenant,branch,installation,generation,$4,$5 FROM hybrid.site WHERE tenant=$1 AND branch=$2 AND installation=$3`,
      [s.tenant,s.branch,s.installation,actor,action+' '+id]);
    await c.query('SET LOCAL ROLE hybrid_worker');
    if(action==='cash')await enqueue(c,s,'shop',{kind:'outcome',operation:'dispatch-'+assignment+'-cash-'+ticket.handed,
      payload:JSON.stringify({action:'dispatch',id,hash:row.request.hash,assignment,handed:ticket.handed})});
    if(publish)await enqueue(c,s,'shop',{kind:'outcome',operation:'dispatch-'+assignment+'-'+stage,
      payload:JSON.stringify({action:'dispatch',id,hash:row.request.hash,assignment,rider:rider??d?.rider,stage,ticket,...(action==='assign'&&d?{replaces:d.assignment}:{})})});
    check(site.epoch===p.epoch(),'restore');
    await c.query('COMMIT');
    // Drop the POS read caches immediately, including when recovery posts a proof.
    // A failed broadcast must never turn a committed handover into a failed operation.
    if (action === 'pickup' || action === 'inspect' || action === 'post' || action === 'cash') {
      void notifyDailyReportUpdated(p.tenant, action === 'cash' ? 'daily_report_updated' : 'inventory_updated')
        .catch(() => console.warn('Hybrid POS refresh notification failed'));
    }
    return {stage,ticket};
  }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

// A closed date or failed financial transaction cannot block the bridge or discard a rider receipt.
export async function postPending(o:Local){
  if(!o.posting)return;
  const pending=await scoped(o.pool,o.binding,async c=>(await c.query(
    "SELECT id,assignment FROM hybrid.dispatch WHERE proof IS NOT NULL AND stage='transit' ORDER BY updated")).rows);
  for(const r of pending){
    try{await fulfill(o,r.id,{action:'post',assignment:r.assignment},'connector','system')}
    catch{console.warn('Hybrid delivery pending posting review',r.id)}
  }
}

// Caller holds the site, dispatch and receiving drawer locks in a single transaction.
// The receipt primary key gates all three writes, including after a lost acknowledgement.
export async function postRiderReceipt(c:PoolClient,p:Posting,key:string[],receipt:string,
  shiftId:string,actor:string,amount:number,stage:string,now:number) {
  await c.query(`INSERT INTO hybrid.receipts(tenant,branch,id,receipt,tenant_id,shift_id,actor,amount)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[...key,receipt,p.tenant,shiftId,actor,amount]);
  await journal(c,p,now,'HR-'+receipt,receipt,[[COA.CASH_ON_HAND,amount],[stage==='invoiced'?p.cashCode:p.differenceCode,-amount]]);
  // Drawer attribution is on the receipt. The linked account is shared by the tenant.
  // Never choose the first of several links or replace the stored opening basis.
  const links=await c.query(`SELECT b.id,b.account_type,b.balance
    FROM shop_bank_accounts b JOIN accounts a ON a.tenant_id=b.tenant_id AND a.id=b.chart_account_id
    WHERE b.tenant_id=$1 AND a.code=$2 AND b.is_active AND a.is_active
    ORDER BY b.id FOR UPDATE OF b`,[p.tenant,COA.CASH_ON_HAND]);
  check(links.rowCount===1 && links.rows[0].account_type==='Cash' && links.rows[0].balance!=null,
    'Receiving drawer needs one active linked cash account with a known balance');
  const moved=await c.query(`UPDATE shop_bank_accounts SET balance=balance+$3::numeric/100,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND is_active`,[p.tenant,links.rows[0].id,amount]);
  check(moved.rowCount===1,'Receiving cash account unavailable');
}
