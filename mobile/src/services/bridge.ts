import {channel,hybrid,pageShop,scopeKey} from './channel'
import {getMobileSession,workOwner} from './mobileSession'
import type {PendingOrderPayload} from './orderSyncStore'
import {hybridAmount} from '../../../server/shared/hybridAmount'

type Card=Parameters<typeof hybridAmount>[0]&{brand?:string;brand_id?:string;parts?:{id:string;quantity:number}[];revision:string;name:string;category:string;image?:string;available:string;increment:string;unit:string;maximum?:string}
export type CartQuote=Parameters<typeof hybridAmount>[0]&{revision:string;increment?:string;unit?:string}
type Selection={id:string;qty:string;revision:string}
type Snapshot={products:Card[];inventoryCurrent:boolean;ordering:boolean;reason:string}
type Receipt={id:string;cart:string;lines:Selection[];replaces?:string}
import {getApiBaseUrl} from './apiOrigin'
const base=(slug:string)=>getApiBaseUrl()+'/store/'+encodeURIComponent(slug)
export const reference=(id:string)=>'H-'+id.slice(0,8).toUpperCase()
async function access(slug:string,path:string,data?:object,destination?:string,pin?:number[]){
 const session=getMobileSession(slug)
 if(!hybrid(slug)||pageShop()!==slug||(!session&&path!=='/catalogue')||(session&&session.tenantId!==channel(slug)?.id))throw Error('Verify your shop and sign in again.')
 const r=await fetch(base(slug)+path,{cache:'no-store',method:data?'POST':'GET',
  headers:{'Content-Type':'application/json','x-hybrid-version':'2',...(session?{Authorization:'Bearer '+session.token}:{}),
  ...(pin?{'x-delivery-location':JSON.stringify(pin)}:{}),...(destination?{'x-delivery-destination':encodeURIComponent(destination)}:{})},body:data?JSON.stringify(data):undefined})
 if(r.status===413)throw new RangeError('Order too large. Your cart has been saved.')
 if(!r.ok)throw Error(r.status===409?'Refresh the cart and check availability.':'Shop unavailable. Your cart is saved.')
 if(session?.token!==getMobileSession(slug)?.token||pageShop()!==slug)throw Error('Account changed')
 return r.json()
}
export async function catalogue(slug:string):Promise<Snapshot>{return access(slug,'/catalogue')}
const group=(name:string)=>({id:name,name})
export function products(slug:string,items:Card[]){
 return items.map(p=>{
  const stock=Math.min(+p.available,p.maximum?+p.maximum:Infinity)
  return {...p,hybridQuote:{id:p.id,unit:p.unit,revision:p.revision,increment:p.increment,price:p.price,taxRate:p.taxRate,taxParts:p.taxParts,taxInclusive:p.taxInclusive},price:+p.price,retail_price:+p.price,mobile_price:+p.price,sku:p.id,stock,available_stock:stock,
    category_id:p.category,category_name:p.category,tax_rate:p.taxInclusive?0:p.taxRate||0,
    image_url:p.image?base(slug)+'/media/'+encodeURIComponent(p.image):null}
 })
}
// A hosted recipe or list is a suggestion only. Rebind every line to a published POS ID.
export async function publishedLines<T extends {productId:string;quantity:number}>(slug:string,lines:T[]):Promise<T[]>{
 if(!hybrid(slug)||!lines.length)return lines
 const snapshot=await catalogue(slug)
 if(!snapshot.inventoryCurrent)throw Error('Check current shop availability before adding items.')
 const items=new Map(products(slug,snapshot.products).filter(p=>!p.parts).map(p=>[p.id,p]))
 return lines.map(line=>{
  const p=items.get(line.productId),qty=line.quantity
  if(!p||!(qty>0&&qty<=p.stock)||Math.abs(qty/Number(p.increment)-Math.round(qty/Number(p.increment)))>0.000001)
   throw Error('Check the published products, quantities and availability before adding items.')
  return {...line,hybridQuote:p.hybridQuote,name:p.name,sku:p.sku,price:p.price,tax_rate:p.tax_rate,
   image_url:p.image_url??undefined,available_stock:p.stock}
 })
}
export async function browse(slug:string,path:string){
 const url=new URL(path,location.origin),q=url.searchParams
 const list=products(slug,(await catalogue(slug)).products)
 const route=decodeURIComponent(url.pathname.split('/'+slug+'/').pop()!)
 const cat=q.getAll('categoryIds[]'),term=(q.get('search')||q.get('q')||'').toLowerCase().trim()
 if(route==='categories')return Array.from(new Set(list.map(p=>p.category))).map(group)
 const brands=new Map<string,string>()
 for(const p of list)if(p.brand_id&&p.brand)brands.set(p.brand_id,p.brand)
 if(route==='brands')return [...brands].map(([id,name])=>({id,name})).sort((a,b)=>a.name.localeCompare(b.name))
 if(route.startsWith('products/')&&!route.endsWith('/recommendations')){
   const p=list.find(p=>p.id===route.slice(9));if(!p)throw Error('Unavailable product');return p
 }
 const availability=q.get('availability')
 const filters=q.getAll('brandIds[]')
 if(!cat.length&&q.has('category'))cat.push(q.get('category')!)
 const eligible=list.filter(p=>(!cat.length||cat.includes(p.category))&&(!filters.length||filters.includes(p.brand_id??''))&&
  (!term||[p.name,p.brand,p.category].some(x=>x?.toLowerCase().includes(term)))&&
  (!q.has('minPrice')||p.price>=Number(q.get('minPrice')))&&(!q.has('maxPrice')||p.price<=Number(q.get('maxPrice')))&&
  (!q.has('lowPriceMax')||p.price<=Number(q.get('lowPriceMax')))&&
  (availability==='out_of_stock'?p.stock<=0:availability==='pre_order'?false:
    q.has('showUnavailable')&&!q.has('filterInStock')||p.stock>0)&&(!q.has('onSale')||p.id.startsWith('deal-')))
 if(route==='offers'||route.startsWith('offers/')){
   const offers=eligible.filter(p=>p.parts?.length).map(p=>{
     const items=p.parts!.map(x=>{
       const part=list.find(v=>v.id===x.id)
       if(!part)throw Error('Offer unavailable')
       return {product_id:x.id,quantity:x.quantity,unit_price:part.price,tax_rate:part.tax_rate,
         name:part.name,image_url:part.image_url}
     })
     return {id:p.id,title:p.name,offer_type:'bundle',fixed_price:p.price,items,hybridQuote:p.hybridQuote}
   })
   return route==='offers'?offers:offers.find(o=>o.id===route.slice(7))
 }
 if(route==='search/suggestions'){
   const items=eligible.slice(0,8).map(p=>({id:p.id,label:p.name,subtitle:p.category}))
   const matches=[...brands].filter(([,name])=>term&&name.toLowerCase().includes(term)).map(([id,label])=>({id,label}))
   return {sections:[...(items.length?[{type:'product',title:'Products',items}]:[]),...(matches.length?[{type:'brand',title:'Brands',items:matches}]:[])]}
 }
 if(route==='search/recommendations'){
   return {similar:eligible.slice(0,6),categories:Array.from(new Set(list.map(p=>p.category))).map(group)}
 }
 if(route==='search/trending')return []
 if(route.endsWith('/recommendations')){
  const current=list.find(p=>p.id===route.split('/')[1])
  return {items:eligible.filter(p=>p.category===current?.category&&p!==current).slice(0,8)}
 }
 const sort=q.get('sortBy')||''
 if(sort.includes('price'))eligible.sort((a,b)=>(a.price-b.price)*(sort.includes('desc')||sort==='price_high_low'?-1:1))
 if(sort==='a_z'||sort==='z_a')eligible.sort((a,b)=>a.name.localeCompare(b.name)*(sort==='z_a'?-1:1))
 const size=Math.max(1,Number(q.get('limit'))||50),start=Number(q.get('cursor'))||Math.max(0,(Number(q.get('page'))-1)*size)
 const more=start+size<eligible.length
 return {items:eligible.slice(start,start+size),hasMore:more,nextCursor:more?String(start+size):null,nextPage:more?Math.floor(start/size)+2:null,total:eligible.length}
}
export function customerTime(ms:unknown,zone:unknown){
 if(typeof ms!=='number'||!Number.isSafeInteger(ms)||ms<=0||typeof zone!=='string'||!zone)return
 try{return new Intl.DateTimeFormat('en-PK',{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(ms)}
 catch{return}
}
export async function history(slug:string){
 const session=getMobileSession(slug),data=await access(slug,'/orders')
 if(data.customer!==session?.customerId)throw Error('Wrong customer')
 return data.orders.map((o:any)=>{
  const d=o.dispatch,t=d?.ticket,failed=['failed','inspected'].includes(d?.stage)
  const tax=o.items.reduce((sum:number,l:any)=>sum+(l.tax||0),0)
  const status=d?.stage==='invoiced'?'Delivered':failed?'DeliveryUnsuccessful':['declined','cancelled','expired'].includes(o.state)?'Cancelled':
    d?.stage==='transit'?'OutForDelivery':o.state==='accepted'?'Confirmed':'Pending'
  return {...o,replacement:data.orders.find((n:any)=>n.replaces===o.id)?.id,order_number:reference(o.id),status,created_at:o.created,payment_method:'COD',delivery_address:o.destination,delivery_lat:o.pin_location?.[0],delivery_lng:o.pin_location?.[1],
   subtotal:(o.subtotal-tax)/100,grand_total:o.subtotal/100,tax_total:tax/100,delivery_fee:0,
   delivery_status:failed?'FAILED':d?.stage==='invoiced'?'DELIVERED':d?.stage==='transit'?(t?.arrived?'ARRIVED':t?.onWay?'ON_THE_WAY':'PICKED'):d?'ASSIGNED':null,
   items:o.items.map((l:any)=>({...l,quantity:Number(l.qty),product_name:l.name,unit_price:+l.price,subtotal:l.amount/100})),
   invoice:d?.stage==='invoiced'?t?.invoice:undefined,code:o.state==='accepted'&&['authorized','transit'].includes(d?.stage)?d.pin:undefined,
   cancellation: o.state==='cancelled'
     ? o.reason==='reviewed'?'Cancellation approved by shop':o.reason==null?'Cancelled at your request':undefined
     : o.state==='declined'?'Order declined':o.state==='expired'?'Order expired':undefined,
   collection:failed?t?.held:d?.stage==='invoiced'?t?.collected:undefined,
   unsuccessfulReason:failed&&d.failure==='unreachable'?"We couldn't reach you":undefined,
   outcomeTime:customerTime(failed?t?.failed:t?.delivered,data.zone)}
 })
}
export async function orders(slug:string,path:string,data?:object){
 const id=path.split('/')[2]
 if(id==='chat-threads')return access(slug,'/customer/threads')
 if(path.endsWith('/chat'))return access(slug,'/customer/chat/'+encodeURIComponent(id),data)
 if(path.endsWith('/delivery-eta'))return access(slug,'/customer/eta/'+encodeURIComponent(id))
 if(data&&path.endsWith('/cancel'))return access(slug,'/orders/'+encodeURIComponent(id)+'/cancel',{})
 if(data)throw Error('This action is not available for this order.')
 const items=await history(slug)
 if(!id)return {items,hasMore:false}
 const row=items.find((x:any)=>x.id===id)
 if(!row)throw Error('Order unavailable')
 if(row.dispatch?.stage==='transit'){
   const gps=await access(slug,'/customer/position/'+encodeURIComponent(id)).catch(()=>null)
   if(gps)Object.assign(row,gps)
 }
 return row
}
export function cartId(slug:string){
 const key='hybrid-basket:'+workOwner(slug)
 let id=localStorage.getItem(key)
 if(!id){id=crypto.randomUUID();localStorage.setItem(key,id)}
 return id
}
export async function submit(slug:string,payload:PendingOrderPayload,expected:number,cart:string,replaces?:string){
 const owner=workOwner(slug)
 if(!owner||!navigator.locks||!navigator.onLine)throw Error('Online ordering is temporarily unavailable. Your shopping cart has been saved. Please try again shortly.')
 if(payload.paymentMethod!=='COD'||payload.scheduledDeliveryAt||payload.offerBundles?.length)throw Error('This checkout requires immediate cash on delivery.')
 const key='hybrid-submit:'+owner+(replaces?':'+replaces:'')
 return navigator.locks.request(key,async()=>{
  if(workOwner(slug)!==owner||scopeKey(slug)+':'+getMobileSession(slug)?.customerId!==owner)throw Error('Sign in again')
  const prior=JSON.parse(localStorage.getItem(key)||'null') as Receipt|null
  const existing=prior&&prior.cart===cart
  if(existing){
    const found=(await history(slug)).find((o:any)=>o.id===prior.id)
    if(found){
      if(found.items.length!==payload.items.length||!payload.items.every(x=>found.items.some((y:any)=>y.id===x.productId&&y.quantity===x.quantity)))throw Error('Check My Orders before editing the earlier submission.')
      return found.id
    }
  }
  const v=await catalogue(slug)
  if(!v.inventoryCurrent||!v.ordering)throw Error('Online ordering is temporarily unavailable. Your shopping cart has been saved. Please try again shortly.')
  let amount=0
  const lines=payload.items.map(l=>{
   const p=v.products.find(p=>p.id===l.productId)
   if(p&&(l as {revision?:string}).revision!==p.revision)throw Error('Product terms changed. Review the current item and add it to the cart again.')
   if(!p||+p.available<l.quantity||p.maximum&&+p.maximum<l.quantity)throw Error('Check available stock and quantity limits.')
   amount+=hybridAmount(p,l.quantity).amount
   return {id:p.id,qty:String(l.quantity),revision:p.revision}
  })
  if(amount!==Math.round(expected*100))throw Error('The total changed. Review current prices before placing the order.')
  if(existing&&JSON.stringify(lines)!==JSON.stringify(prior.lines))throw Error('Check My Orders for the previous submission first.')
  const refused=key+':too-large'
  const terms=JSON.stringify([cart,lines,lines.map(l=>v.products.find(p=>p.id===l.id)?.name)])
  if(localStorage.getItem(refused)===terms)throw Error('Order too large. Review the cart before retrying.')
  const request:Receipt=existing?prior:{id:crypto.randomUUID(),cart,lines,...(replaces?{replaces}:{})}
  if(!replaces&&cartId(slug)!==cart)throw Error('This cart was submitted in another tab. Check My Orders.')
  localStorage.setItem(key,JSON.stringify(request))
  const delivery=[payload.deliveryAddress,payload.deliveryNotes].filter(Boolean).join(' · ')
  const pin=payload.deliveryLat!=null&&payload.deliveryLng!=null?[payload.deliveryLat,payload.deliveryLng]:undefined
  let v2
  try{v2=await access(slug,'/orders',request,delivery,pin)}
  catch(error){
   if(error instanceof RangeError&&workOwner(slug)===owner){
    localStorage.setItem(refused,terms)
    localStorage.removeItem(key)
   }
   throw error
  }
  localStorage.removeItem(refused)
  if(v2.id!==request.id)throw Error('Check the original order before retrying.')
  return request.id
 })
}

export async function reconfirm(slug:string,order:any){
 const v=await catalogue(slug)
 const lines=order.items.map((i:any)=>{
   const product=v.products.find(p=>p.id===i.id)
   if(!product||Number(product.available)<i.quantity)throw Error('A product is unavailable.')
   return {productId:i.id,quantity:i.quantity,total:hybridAmount(product,i.quantity).amount,name:product.name,revision:product.revision}
 })
 const amount=lines.reduce((n:number,x:any)=>n+x.total,0)/100
 const message=lines.map((x:any)=>x.name+' × '+x.quantity+' · PKR '+(x.total/100).toFixed(2)).join('\n')
 if(!confirm(message+'\nPrevious PKR '+Number(order.grand_total).toFixed(2)+' · Revised PKR '+amount.toFixed(2)+'\nConfirm the revised order?'))return
 return submit(slug,{items:lines,deliveryAddress:order.destination,deliveryLat:order.delivery_lat,deliveryLng:order.delivery_lng,paymentMethod:'COD',idempotencyKey:order.id},amount,order.id,order.id)
}

export const finalInvoice=(slug:string,id:string)=>access(slug,'/orders/'+encodeURIComponent(id)+'/invoice')
