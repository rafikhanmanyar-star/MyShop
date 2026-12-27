type Session={riderId:string;tenantId:string;shopSlug:string;token:string;fulfillment:string}
export function session():Session|null {
  try {
    const s=JSON.parse(sessionStorage.getItem('rider_session_v2')||'null')
    return s?.token && s.token===sessionStorage.getItem('rider_token') && s.riderId && s.shopSlug && s.tenantId &&
      ['cloud','hybrid'].includes(s.fulfillment) ? s : null
  } catch {return null}
}
export function riderScope(s=session()){
  return s ? JSON.stringify([s.tenantId,s.shopSlug,s.fulfillment,s.riderId]) : ''
}
export const hybrid=()=>session()?.fulfillment==='hybrid'
type Job={id:string;assignment:string;stage:string;created:string;updated:string;destination:string;customer_name:string;customer_phone:string;
  pin_location?:number[];pending:boolean;awaiting_code?:boolean;due:number;collected:number|null;handed:number|null;occurred:number|null;accepted_ms?:number;on_way:number|null;arrived:number|null;
  challan:string;items:{name:string;qty:string;amount:number}[]}
type Report={assignment:string;action:string;event:string;collected:number;occurred:number;pin?:string;reason?:string;
  waiting?:boolean;invalid?:boolean;early?:boolean;rejection?:'pickup'|'clock'}
const read=<T>(k:string,f:T):T=>JSON.parse(localStorage.getItem(k)||'null')??f
const day=(v:number)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Karachi'}).format(v)
const once=<T>(key:string,work:()=>Promise<T>)=>navigator.locks?navigator.locks.request(key,work):work()
const terminal=(j:Job)=>['failed','invoiced','inspected'].includes(j.stage)
const ref=(j:Job)=>'H-'+j.id.slice(0,8).toUpperCase()
function project(j:Job,r:Report|null){
  const status=j.stage==='invoiced'?'DELIVERED':terminal(j)?'FAILED':j.stage==='transit'?(j.on_way?'ON_THE_WAY':'PICKED'):'ASSIGNED'
  const difference=j.collected!=null&&j.collected!==j.due?
    ' Collection discrepancy. Expected PKR '+(j.due/100).toFixed(2)+'. Report the difference to staff.':''
  const note=j.stage==='invoiced'?'Delivery already completed. Collected PKR '+((j.collected??0)/100).toFixed(2)+'.'+difference:
    terminal(j)?j.challan:
    j.pending?'Submitted · Collected PKR '+((j.collected??0)/100).toFixed(2)+'. Pending POS synchronization.':
    r?.early?(r.rejection==='pickup'?'Physical pickup was not confirmed at the reported time. Check handover with staff.':
      r.rejection==='clock'?'Clock synchronization issue. Check automatic date and time with staff.':
      'Previous report rejected. Check pickup and clock synchronization with staff.')+' Report any cash before submitting again.':
    r?.invalid?'Incorrect delivery code. Re-enter the code for the same collection.':
    r?.waiting?'Waiting for shop pickup confirmation. Evidence saved.':r?'Saved for sync. Do not submit again.':j.challan
  return {order_id:j.id,delivery_order_id:j.assignment,order_number:ref(j),order_status:status,delivery_status:status,
    created_at:j.created,accepted_at:j.accepted_ms?new Date(j.accepted_ms).toISOString():null,authorized:j.stage!=='assigned',arrived_at:j.arrived?new Date(j.arrived).toISOString():null,
    delivery_lat:j.pin_location?.[0],delivery_lng:j.pin_location?.[1],delivery_address:j.destination,customer_name:j.customer_name,customer_phone:j.customer_phone,payment_method:'COD',
    grand_total:j.due/100,cod_expected:j.due/100,cod_collected:j.collected==null?null:j.collected/100,
    item_count:j.items.length,unit_count:Number(j.items.reduce((total,x)=>total+Number(x.qty),0).toFixed(4)),items:j.items.map(x=>({product_name:x.name,quantity:Number(x.qty),subtotal:x.amount/100})),
    delivery_notes:note,reportLocked:(j.pending||!!r&&!r.invalid&&!r.early),reportAmount:r?.invalid?r.collected/100:undefined}
}
export async function bridge(api:string,s:Session,path:string,opts:RequestInit){
  const scope=riderScope(s), cache='rider.jobs:'+scope, report=(id:string)=>'rider.proof:'+scope+':'+id
  const base=api+'/store/'+encodeURIComponent(s.shopSlug)+'/dispatch'
  const assertSession=()=>{if(session()?.token!==s.token)throw Error('Sign in again')}
  const send=async(id:string,body?:object)=>{
    assertSession()
    const res=await fetch(base+(id?'/'+encodeURIComponent(id):'?history=1'),{
      method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,cache:'no-store',
      headers:{authorization:'Bearer '+s.token,'content-type':'application/json'},signal:AbortSignal.timeout(12000)})
    assertSession()
    const data=await res.json().catch(()=>null)
    if(!data||res.status===401||res.status===403)throw Error('Sign in again to verify this assignment')
    if(!res.ok&&!data.pending&&!data.beforePickup&&!data.clockReview)throw Error(data.error||'Check assignment')
    return data
  }
  const cached=()=>read<Job[]>(cache,[])
  const save=(k:string,r:Report)=>localStorage.setItem(k,JSON.stringify(r))
  const transmit=async(j:Job,r:Report)=>{
    const k=report(j.assignment)
    let result
    try{result=await send(j.id,r)}
    catch(e){if(e instanceof TypeError||e instanceof DOMException)return;throw e}
    if(result.confirmed)localStorage.removeItem(k)
    else if(result.pending)save(k,{...r,pin:undefined,waiting:false,invalid:true})
    else if(result.beforePickup||result.clockReview)save(k,{...r,pin:undefined,early:true,waiting:false,rejection:result.beforePickup?'pickup':'clock'})
    else if(result.waitingForPickup)save(k,{...r,waiting:true})
    else throw Error('Unconfirmed delivery evidence')
  }
  const [url,qs]=path.split('?'),query=new URLSearchParams(qs)
  const [,kind,id,action]=url.split('/')
  if(kind==='chat'||kind==='route'||kind==='position'){
    const suffix=kind==='position'?'position':kind==='route'?'route':id==='threads'?'threads':'chat/'+encodeURIComponent(id)
    assertSession()
    const res=await fetch(api+'/store/'+encodeURIComponent(s.shopSlug)+'/rider/'+suffix,
      {...opts,cache:'no-store',headers:{authorization:'Bearer '+s.token,'content-type':'application/json'}})
    const data=await res.json()
    assertSession()
    if(!res.ok)throw Error(data.error||'Check assignment')
    return data
  }
  if(kind==='orders'&&action){
    const j=cached().find(x=>x.id===id)
    if(!j)throw Error('Refresh the assignment')
    if(action==='picked')throw Error('POS staff must confirm handover')
    if(!['delivered','failed'].includes(action))return send(id,{assignment:j.assignment,event:crypto.randomUUID(),action:action==='accept'?'authorize':action})
    const body=JSON.parse(String(opts.body)),k=report(j.assignment)
    if(j.stage==='invoiced')throw Error('Delivery already completed.')
    if(j.pending)throw Error('Delivery report already submitted. Pending POS synchronization.')
    if(!['transit','authorized'].includes(j.stage))throw Error('Check physical pickup with staff.')
    if(typeof body.codCollected!=='number'||!Number.isFinite(body.codCollected)||body.codCollected<0)
      throw Error('Check pickup and enter the amount collected, including zero')
    if(action==='delivered'&&(body.proofType!=='otp'||!/^\d{8}$/.test(body.proofData)))throw Error('Enter the eight digit delivery code')
    return once(k,async()=>{
      assertSession()
      const old=read<Report|null>(k,null),collected=Math.round(body.codCollected*100)
      if(old&&!old.early&&(!old.invalid||old.action!==action||old.collected!==collected))throw Error('Collection already recorded. Check the pending report.')
      // Keep the original device instant even offline. Only the bridge can compare it with receipt time.
      const r:Report={assignment:j.assignment,action,event:crypto.randomUUID(),occurred:Date.now(),collected,
        ...(action==='failed'?{reason:[body.reason,body.notes].filter(Boolean).join(' · ').slice(0,256)}:{pin:body.proofData})}
      if(old?.invalid){r.occurred=old.occurred;r.event=old.event}
      save(k,r)
      if(navigator.onLine)await transmit(j,r)
      return {}
    })
  }
  const jobs=await once(cache,async()=>{
    assertSession()
    if(!navigator.onLine)return cached()
    let list:Job[]
    try{list=(await send('')).orders}
    catch(e){if(e instanceof TypeError||e instanceof DOMException)return cached();throw e}
    if(!Array.isArray(list))throw Error('Invalid dispatch response')
    for(const j of list){
      const k=report(j.assignment)
      if(!localStorage.getItem(k))continue
      await once(k,async()=>{
        const r=read<Report|null>(k,null)
        if(!r)return
        if(j.pending||terminal(j)){localStorage.removeItem(k);return}
        // Pickup synchronization already resolved the buffered report. Never resend a
        // rejected report with a later receipt time, even if its original timestamp now fits.
        if(r.waiting&&j.stage==='transit'&&j.awaiting_code===false){
          save(k,{...r,pin:undefined,early:true,waiting:false,rejection:'pickup'})
          return
        }
        if(!r.invalid&&!r.early&&(!r.waiting||j.stage==='transit'))await transmit(j,r)
      })
    }
    assertSession()
    localStorage.setItem(cache,JSON.stringify(list))
    return list
  })
  const rows=jobs.map(j=>project(j,read<Report|null>(report(j.assignment),null)))
  if(kind==='orders'){
    if(id){const row=rows.find(x=>x.order_id===id);if(!row)throw Error('Assignment unavailable');return row}
    const tab=query.get('bucket')
    const available=rows.filter((_,i)=>!tab||tab===(terminal(jobs[i])?'completed':jobs[i].stage==='assigned'?'assigned':'active'))
    const start=Number(query.get('offset')||0),end=start+Number(query.get('limit')||40)
    return {orders:available.slice(start,end),hasMore:end<available.length}
  }
  const today=day(Date.now()),count=(stage:string)=>jobs.filter(j=>j.stage===stage).length
  const received=jobs.filter(j=>j.occurred&&day(j.occurred)===today)
  const sum=(list:Job[])=>list.reduce((v,j)=>v+(j.collected??0),0)/100
  const summary={assigned_pending:count('assigned'),pickup_pending:count('authorized'),deliveries_pending:count('transit'),
    delivered_today:received.filter(j=>j.stage==='invoiced').length,cod_collected_today:sum(received),
    cod_pending:jobs.reduce((v,j)=>v+(j.collected??0)-(j.handed??0),0)/100}
  if(kind==='summary')return summary
  if(kind==='cash-summary')return {...summary,orders:jobs.filter(j=>j.stage!=='assigned').map(j=>({
    order_id:j.id,order_number:ref(j),status:({invoiced:'Delivered · Invoiced',failed:'Delivery unsuccessful',inspected:'Delivery unsuccessful · Inspected',transit:'In transit',authorized:'Awaiting pickup'} as Record<string,string>)[j.stage]??j.stage,expected:j.due/100,collected:j.collected==null?null:j.collected/100,
    handed:(j.handed??0)/100,outstanding:((j.collected??0)-(j.handed??0))/100,
    difference:j.stage==='invoiced'?(j.due-(j.collected??0))/100:null}))}
  if(kind==='analytics'){
    const days=Math.max(1,Math.min(365,Number(query.get('days')||30)))
    const first=day(Date.now()-(days-1)*86400000)
    const period=jobs.filter(j=>terminal(j)&&j.occurred&&day(j.occurred)>=first)
    const completed=period.filter(j=>j.stage==='invoiced').length
    return {...summary,period_days:days,total_deliveries:period.length,completed,failed:period.length-completed,
      success_rate:period.length?Math.round(completed*100/period.length):0,cod_collected:sum(period),distance_km:null,
      daily:[...new Set(period.map(j=>day(j.occurred!)))].sort().map(date=>{
        const group=period.filter(j=>day(j.occurred!)===date)
        return {day:date,deliveries:group.filter(j=>j.stage==='invoiced').length,cod:sum(group)}
      })}
  }
  throw Error('This service requires a linked dispatch record.')
}
