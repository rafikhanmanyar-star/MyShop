import {resolveTenantTimezone} from '../utils/shopTimezone.js';
import {localDaySql} from '../utils/storageTime.js';
import {verifiedPosContact} from './verifiedBuyer.js';
import {resolveChannel} from '../hybrid/directory.js';

type Amount = {product_id:string, quantity:number, subtotal:number, purchase_count:number, product_name:string, product_sku:string};
export type Spend = {source:'native'|'hybrid'|'unknown', lines:Amount[]|null};

// A plan is not a ledger. Read original lines and their valid returns in one
// snapshot, grouped by the shop day of the sale/delivery, never receipt time.
export async function monthlySpend(db:any, tenant:string, buyer:string, month:number, year:number):Promise<Spend>{
    if(resolveChannel(tenant).mode==='hybrid')return {source:'hybrid',lines:null};
    const zone=await resolveTenantTimezone(tenant);
    const period=String(year)+'-'+String(month).padStart(2,'0');
    const rows=await db.query(`
      WITH identity AS (
        SELECT c.id, c.pos_contact_id, (${verifiedPosContact}) verified
        FROM customers c JOIN mobile_customers m ON m.id=c.id AND m.tenant_id=c.tenant_id
        WHERE c.tenant_id=$1 AND c.id=$2 AND m.is_verified
      ), native AS (
        SELECT * FROM mobile_orders o WHERE tenant_id=$1 AND customer_id=$2
          AND status='Delivered' AND (delivered_at IS NULL OR left(${localDaySql('o.delivered_at',zone)},7)=$3)
      ), sales AS (
        SELECT s.id FROM shop_sales s JOIN identity i ON i.verified=s.customer_id
        WHERE s.tenant_id=$1 AND s.status='Completed' AND s.correction_status IS NULL
          AND s.payment_method<>'Hybrid COD' AND left(${localDaySql('s.created_at',zone)},7)=$3
      ), originals AS (
        SELECT 'pos' kind,s.id doc,l.id line,l.product_id,l.quantity,l.subtotal
        FROM sales s LEFT JOIN shop_sale_items l ON l.sale_id=s.id AND l.tenant_id=$1
        UNION ALL
        SELECT 'mobile',o.id,l.id,l.product_id,l.quantity,l.subtotal
        FROM native o LEFT JOIN mobile_order_items l ON l.order_id=o.id AND l.tenant_id=$1
      ), net AS (
        SELECT l.product_id, l.quantity-COALESCE(sum(r.qty),0) quantity,
          CASE WHEN l.quantity=COALESCE(sum(r.qty),0) THEN 0 ELSE l.subtotal-COALESCE(sum(r.amount),0) END subtotal
        FROM originals l LEFT JOIN LATERAL (
          SELECT ri.quantity qty,ri.total_price amount FROM shop_sales_returns h
          JOIN shop_sales_return_items ri ON h.id=ri.sales_return_id AND h.tenant_id=ri.tenant_id
          WHERE h.tenant_id=$1 AND h.correction_status IS NULL AND ri.product_id=l.product_id AND (
            (l.kind='pos' AND h.original_sale_id=l.doc AND ri.sale_line_item_id=l.line)
            OR (l.kind='mobile' AND h.original_mobile_order_id=l.doc AND ri.mobile_order_line_item_id=l.line))
        ) r ON TRUE GROUP BY l.kind,l.doc,l.line,l.product_id,l.quantity,l.subtotal
      ), sums AS (
        SELECT product_id,sum(quantity) quantity,sum(subtotal) subtotal,count(*) FILTER (WHERE quantity>0) purchase_count FROM net GROUP BY product_id
      )
      SELECT EXISTS(SELECT 1 FROM identity WHERE pos_contact_id IS NULL OR verified IS NOT NULL)
        AND NOT EXISTS(SELECT FROM native WHERE delivered_at IS NULL OR order_source='voice'
          OR converted_from_voice_order_id IS NOT NULL OR pos_synced)
        AND NOT EXISTS(SELECT FROM net WHERE quantity IS NULL OR subtotal IS NULL OR quantity<0 OR subtotal<0) covered,
        COALESCE((SELECT json_agg(json_build_object('product_id',a.product_id,'quantity',a.quantity,
          'subtotal',a.subtotal,'purchase_count',a.purchase_count,'product_name',p.name,'product_sku',p.sku) ORDER BY a.product_id)
          FROM sums a LEFT JOIN shop_products p ON p.id=a.product_id AND p.tenant_id=$1 WHERE a.quantity>0),'[]') AS lines
    `,[tenant,buyer,period]);
    const row=rows[0];
    if(row?.covered!==true || !Array.isArray(row.lines) || row.lines.some((v:Amount)=>!v.product_name))
      return {source:'unknown',lines:null};
    return {source:'native',lines:row.lines};
}

const cents=(n:unknown)=>Math.round(Number(n)*100);

export function mergeActuals(items:any[],spend:Spend){
    const byId=new Map((spend.lines??[]).map(l=>[l.product_id,l]));
    const planned=items.filter(x=>Number(x.planned_quantity)>0);
    const ids=new Set(planned.map(i=>i.product_id));
    const extra=(spend.lines??[]).filter(l=>!ids.has(l.product_id)).map(l=>({
        product_id:l.product_id,product_name:l.product_name,product_sku:l.product_sku,
        budget_item_id:'actual-'+l.product_id,planned_quantity:0,planned_price:0,planned_total:0
    }));
    return [...planned,...extra].map(item=>{
        const line=byId.get(item.product_id);
        const amount=spend.lines?line?.subtotal??0:null;
        const plan=cents(item.planned_total);
        return {...item,actual_amount:amount,actual_quantity:spend.lines?line?.quantity??0:null,
          variance_amount:amount===null?null:(plan-cents(amount))/100,
          variance_percentage:amount===null||!plan?null:(cents(amount)-plan)*100/plan};
    });
}

export function summarize(budget:any) {
    const items:any[]=budget.items;
    const actualAvailable=budget.actualAvailable===true;
    const plan=cents(budget.total_budget_amount);
    const total=(get:(p:number,a:number)=>number)=>items.reduce((s,x)=>s+get(cents(x.planned_total),cents(x.actual_amount)),0);
    const spent=total((_,a)=>a);
    const known=(n:number)=>actualAvailable?n:null;
    return {
      budgetId:budget.id,month:budget.month,year:budget.year,actualSource:budget.actualSource,actualAvailable,
      totalBudget:plan/100,totalPlanned:total(p=>p)/100,totalActual:known(spent/100),
      totalSaved:known(total((p,a)=>Math.max(0,p-a))/100),totalOverspent:known(total((p,a)=>Math.max(0,a-p))/100),
      remainingBudget:known((plan-spent)/100),progress:known(plan>0?spent*100/plan:0),
      status:budget.status,budgetType:budget.budget_type,totalItems:items.length,
      exceededItems:known(total((p,a)=>Number(p>0 && a>p))),withinItems:known(total((p,a)=>Number(a>0 && a<=p))),
      untouchedItems:known(total((_,a)=>Number(a===0)))
    };
}
