import {documentReference} from '../../../server/shared/documentReference';
import type {OrderCenterCounts, OrderCenterListItem, OrderCenterQueueFilter} from '../types/orderCenter';
import {apiClient} from './apiClient';
import {announceShopDataChanged} from './shopDataEvents';
import {getSetupStatus} from '../config/edition';
type Dispatch={stage:string;rider:string;assignment:string;ticket:{assignedAt?:number;acceptedAt?:number;onWay?:number;arrived?:number;challan:string;invoice?:string;picked:number;delivered?:number;failed?:number;posted?:number;handed?:number;difference?:number;tax?:number;discount?:number;businessDate?:string};
  unverified?:{collected:number};proof?:{collected:number;reason?:string;codeAcceptedAt?:number};lots?:{lot:string;product:string;batch:string;quantity:string;inspection:string}[]};
export type Ticket={pin?:[number,number];created:string;buyer?:number;
  transitions?:{state:string;actor:string;at:string}[]|null;
  receipts?:{amount:number;at:string}[]|null;
  contact?:{name:string;phone:string;riders:{id:string;name:string}[]};dispatch?:Dispatch;destination?:string;id:string;state:string;expires:string;reason:string|null;version:number;subtotal:number;
  items:{id?:string;name:string;qty:string;unit:string;ratio:number;amount:number;price:string;tax?:number}[]};
export type Queue={fulfillment?:boolean;orders:Ticket[];now:number;warning:string|null};
const path='/shop/hybrid-orders';
export const labels:Record<string,string>={awaiting:'Awaiting acceptance',accepted:'Confirmed',cancelled:'Cancelled',
  expired:'Expired',changed:'Customer must reconfirm',review:'Cancellation requested',declined:'Declined'};
export const actions:Record<string,string>={accept:'Accept order',decline:'Decline',keep:'Keep confirmed',release:'Approve cancellation'};

export const cash=(n:number)=>'PKR '+(n/100).toFixed(2);

export const reference=(o:Ticket)=>'H-'+o.id.slice(0,8).toUpperCase();
export function stage(o:Ticket){
  const d=o.dispatch;
  if(o.state!=='accepted'||!d)return labels[o.state]??o.state;
  if(d.stage==='invoiced')return 'Delivered · Invoiced';
  if(d.unverified)return 'Pending evidence';
  if(d.proof&&d.stage==='transit')return 'Pending posting review';
  if(d.stage==='transit'&&d.ticket.arrived)return 'Arrived';
  if(d.stage==='transit'&&d.ticket.onWay)return 'On the way';
  if(o.reason==='Rider declined'&&d.stage==='assigned')return o.reason;
  return ({assigned:'Rider assigned',authorized:'Awaiting pickup',transit:'In transit',
    failed:'Failed · Awaiting inspection',inspected:'Failed · Inspected'} as Record<string,string>)[d.stage]??d.stage;
}
export function orderTimeline(o:Ticket){
  const d=o.dispatch,t=d?.ticket;
  const events:{label:string;at:number}[]=[];
  const add=(label:string,time?:string|number)=>{
    const at=typeof time==='string'?Date.parse(time):time;
    if(at && at>0 && Number.isFinite(new Date(at).valueOf()))events.push({label,at});
  };
  add('Order',o.created);
  for(const e of o.transitions??[]){
    const actor=({staff:'Shop staff',customer:'Customer',validation:'Validation',timer:'Timer'} as Record<string,string>)[e.actor];
    if(e.state!=='pending'&&labels[e.state])add(labels[e.state]+(actor?' · '+actor:''),e.at);
  }
  add('Rider assigned',t?.assignedAt);
  add('Rider accepted',t?.acceptedAt);
  add('Pickup',t?.picked);
  add('On the way',t?.onWay);
  add('Arrived',t?.arrived);
  add('Delivery failed',t?.failed);
  add(d?.proof?.codeAcceptedAt?'Reported delivery':'Delivered',t?.delivered);
  add('Delivery code accepted',d?.proof?.codeAcceptedAt);
  if(d?.proof && (t?.failed || t?.delivered))add('Collected · '+cash(d.proof.collected),t.failed||t.delivered);
  if(t?.invoice)add('Invoice posted',t.posted);
  for(const r of o.receipts??[])add('Received by shop staff · '+cash(r.amount),r.at);
  return events.sort((a,b)=>a.at-b.at).filter((e,i,arr)=>arr.findIndex(v=>v.at===e.at&&v.label===e.label)===i);
}

export function projectQueue(data:Queue,filter:OrderCenterQueueFilter,search:string){
  const counts:OrderCenterCounts={all:0,new:0,voice_pending:0,preparing:0,ready:0,delivered:0,cancelled:0,unpaid:0};
  const items:OrderCenterListItem[]=[];
  const term=search.trim().toLowerCase();
  for(const o of data.orders){
    const d=o.dispatch, name=o.contact?.riders.find(r=>r.id===d?.rider)?.name;
    const status=stage(o);
    if(term&&![o.id,reference(o),o.contact?.name,o.contact?.phone,o.destination,name,d?.ticket?.invoice,
      documentReference(d?.ticket?.invoice||''),documentReference(d?.ticket?.challan||''),d?.ticket?.challan,status,...o.items.map(i=>i.name)].join(' ').toLowerCase().includes(term))continue;
    // A rider's cash balance is never a customer receivable.
    const attention=o.state==='awaiting'||o.state==='review';
    const filters:OrderCenterQueueFilter[]=['all'];
    if(attention)filters.push('new');
    if(['cancelled','declined','expired'].includes(o.state))filters.push('cancelled');
    if(o.state==='accepted'&&d?.stage==='invoiced')filters.push('delivered');
    if(o.state==='accepted'&&(!d||d.stage==='assigned'))filters.push('preparing');
    for(const key of filters)counts[key]++;
    if(!filters.includes(filter))continue;
    items.push({id:o.id,kind:'cart',order_source:'cart',order_number:reference(o),status:d?.stage==='failed'||d?.stage==='inspected'?'DeliveryUnsuccessful':o.state,display_status:status,
      customer_name:o.contact?.name||'Customer',customer_phone:o.contact?.phone||'',grand_total:o.subtotal/100,
      delivery_mode:'delivery',rider_name:name,has_audio:false,converted_from_voice:false,is_unread:attention,
      priority:attention?0:1,created_at:o.created,updated_at:o.created});
  }
  return {counts,items};
}
export async function staffOperation<T=any>(kind:'chat'|'send'|'settings'|'save'|'image'|'preview'|'fleet'|'online'|'today',body?:unknown,id?:string,assignment?:string){
  if(!getSetupStatus()?.hybridOrders)throw Error('Shop unavailable');
  return apiClient.post<T>(path+'/operations',{kind,body,id,assignment});
}
const previews=new Map<string,string>();
export function brandPreview(url:string){
  return previews.get(url)??url;
}
export async function cacheBrandPreviews(branding:any){
  const urls=[branding.logo_url,...(branding.home_promo_slides??[]).map((s:any)=>s.image_url)];
  for(const url of urls){
    if(typeof url!=='string'||!url.startsWith('/api/store/')||previews.has(url))continue;
    const {data}=await staffOperation('preview',url);
    if(previews.size>=32)previews.delete(previews.keys().next().value!);
    previews.set(url,'data:image/webp;base64,'+data);
  }
}
export async function uploadBrandImage(file:File){
  if(!/^image\/(png|webp|jpeg)$/.test(file.type)||file.size>4194304)throw Error('Invalid image');
  const img=await createImageBitmap(file);
  try{
    const canvas=document.createElement('canvas'),scale=Math.min(1,1280/img.width,720/img.height);
    canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale));
    const ctx=canvas.getContext('2d');if(!ctx)throw Error('Image unavailable');
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    for(const quality of [0.84,0.7,0.54,0.4]){
      const data=canvas.toDataURL('image/webp',quality).split(',')[1];
      if(data&&data.length<=180000){
        const result=await staffOperation('image',data);
        await cacheBrandPreviews({logo_url:result.imageUrl});
        return result;
      }
    }
    throw Error('Image too large');
  }finally{img.close()}
}
export const readOrders=()=>apiClient.get<Queue>(path);
export async function applyDecision(o:Ticket,action:string,details:object){
  if(!getSetupStatus()?.hybridOrders)throw Error('Shop unavailable');
  await apiClient.post(path+'/'+encodeURIComponent(o.id),{...details,action,version:o.version});
  if(action==='pickup'||action==='inspect')announceShopDataChanged('inventory_updated');
}
