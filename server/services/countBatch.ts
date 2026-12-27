import { readEdition } from '../config/edition.js'
import {getDatabaseService} from './databaseService.js'

type Line={product:string;sku:string;name:string;unit:string;book:number;cost:number;lots:Array<{id:string;batch:string;book:number}>}
type Entered=Line & {physical:number|null;reason:string;lotCounts:(number|null)[]}
type Apply=(tx:any,input:any)=>Promise<unknown>
const close=(a:number,b:number)=>Math.abs(a-b)<0.00005
function stop(message:string):never{throw Object.assign(Error(message),{statusCode:409})}
async function basis(c:any,t:string,w:string,product?:string):Promise<Line[]>{
 const rows=await c.query(`SELECT i.product_id product,p.sku,p.name,p.unit,i.quantity_on_hand::float8 book,p.cost_price::float8 cost
 FROM shop_inventory i JOIN shop_products p ON p.id=i.product_id AND p.tenant_id=i.tenant_id
 JOIN shop_warehouses w ON w.id=i.warehouse_id AND w.tenant_id=i.tenant_id
 WHERE i.tenant_id=$1 AND i.warehouse_id=$2 AND p.is_active AND w.is_active AND ($3::text IS NULL OR p.id=$3)
 ORDER BY i.product_id FOR UPDATE OF i`,[t,w,product??null])
 const lots=await c.query(`SELECT id,batch_no batch,quantity_remaining::float8 book,product_id product FROM inventory_batches
 WHERE tenant_id=$1 AND warehouse_id=$2 AND quantity_remaining>0 AND ($3::text IS NULL OR product_id=$3)
 ORDER BY expiry_date ASC NULLS LAST,created_at,id FOR UPDATE`,[t,w,product??null])
 return rows.map((r:any)=>({...r,lots:lots.filter((l:any)=>l.product===r.product)}))
}
function parse(x:unknown){
 if(x==null||x==='')return null
 if(!/^\d+(\.\d{1,4})?$/.test(String(x))||!Number.isFinite(Number(x)))stop('Use a nonnegative count with up to four decimals.')
 return Number(x)
}
export async function countBatch(t:string,user:string,b:any,apply:Apply){
 const edition=readEdition()
 if(edition==='cloud')stop('Use the existing Cloud inventory workflow.')
 return getDatabaseService().transaction(async c=>{
  const [actor]=await c.query("SELECT role FROM users WHERE tenant_id=$1 AND id=$2 AND is_active AND role IN ('admin','accountant') FOR SHARE",[t,user])
  if(!actor)stop('Count permission required.')
  if(b.action==='list')return c.query('SELECT * FROM shop_count_reviews WHERE tenant_id=$1 AND reviewed_at IS NULL ORDER BY created_at DESC',[t])
  if(b.action==='book')return basis(c,t,b.site)
  if(b.action==='draft'){
    if(!Array.isArray(b.rows)||!b.rows.length)stop('Select items to count.')
    const current=await basis(c,t,b.site),seen=new Set<string>()
    const lines:Entered[]=b.rows.map((x:any)=>{
      const item=current.find(v=>v.product===x.product)
      if(!item||seen.has(item.product)||x.book!==item.book||x.unit!==item.unit||x.lots?.length!==item.lots.length||
        item.lots.some((v,i)=>v.id!==x.lots[i].id||v.book!==x.lots[i].book))stop('Book or batch changed. Refresh and recount.')
      seen.add(item.product)
      const lotCounts=item.lots.map((v,i)=>parse(x.lotCounts?.[i]))
      const physical=lotCounts.length?lotCounts.some(v=>v===null)?null:Number(lotCounts.reduce<number>((n,q)=>n+(q??0),0).toFixed(4)):parse(x.physical)
      return {...item,physical,lotCounts,reason:String(x.reason??'').trim()}
    })
    return (await c.query('INSERT INTO shop_count_reviews(tenant_id,warehouse_id,prepared_by,lines) VALUES($1,$2,$3,$4::jsonb) RETURNING *',[t,b.site,user,JSON.stringify(lines)]))[0]
  }
  if(b.action!=='confirm'||b.confirmed!==true||actor.role!=='admin')stop('An authorized owner must review the batch.')
  const [draft]=await c.query('SELECT * FROM shop_count_reviews WHERE id=$1 AND tenant_id=$2 FOR UPDATE',[b.id,t])
  if(!draft)stop('Unknown count.')
  if(draft.reviewed_at)return draft
  const results=[]
  for(const x of (draft.lines as Entered[]).slice().sort((a,b)=>a.product.localeCompare(b.product))){
    if(x.physical===null)stop('Missing count. Complete a new review before posting.')
    const delta=Number((x.physical-x.book).toFixed(4))
    if(delta!==0){
      if(edition==='network'&&draft.prepared_by===user)stop('A different authorized approver is required.')
      if(!x.reason)stop('A reason is required for every variance.')
    }
    const [now]=await basis(c,t,draft.warehouse_id,x.product)
    if(!now||now.book!==x.book||now.unit!==x.unit||now.cost!==x.cost||now.lots.length!==x.lots.length||
      now.lots.some((v,i)=>v.id!==x.lots[i].id||v.book!==x.lots[i].book))stop('Stock or batch changed. Recount and review again.')
    const before=x.lots.reduce((n,v)=>n+v.book,0)
    if(x.lots.length&&!close(before,x.book))stop('Unreconciled batches. Retain the draft.')
    if(delta!==0)await apply(c,{type:'Adjustment',productId:x.product,warehouseId:draft.warehouse_id,quantity:delta,expectedOnHand:x.book,
      reason:x.reason,userId:user,referenceId:'count-'+draft.id+'-'+x.product,countLine:true})
    if(x.lots.length){
      const [after]=await basis(c,t,draft.warehouse_id,x.product)
      if(x.lots.some((l,i)=>!close(after.lots.find(a=>a.id===l.id)?.book??0,x.lotCounts[i]!)))
        stop('The existing allocation cannot post this lot variance. Draft retained for review.')
    }
    results.push({product:x.product,quantity:delta,status:delta===0?'matched':'adjusted'})
  }
  return (await c.query('UPDATE shop_count_reviews SET results=$3::jsonb,approved_by=$4,reviewed_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING *',[t,b.id,JSON.stringify(results),user]))[0]
 })
}
