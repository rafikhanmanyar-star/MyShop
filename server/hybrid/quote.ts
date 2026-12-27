import {hybridAmount,type TaxComponent} from '../shared/hybridAmount.js';
import {check,digest} from './store.js';
import type {Card} from './projection.js';
import {priceChannelBundle,type OfferChannel} from '../services/offerPricing.js';

export type Schedule={
  zone:string;
  // Local calendar date keys and local minutes after midnight. Split midnight-spanning windows.
  weekly:Record<number,{order:[number,number][];delivery:[number,number][]}>;
  holidays:string[]; closures:[number,number][];
};
export type Deal={id:string;channel:OfferChannel;components:{id:string;quantity:number}[];
  price:number;from:number;until:number};
export type Rules={schedule:Schedule;offers?:Deal[];now?:()=>number};
export const time=(rules:Rules)=>rules.now?.()??Date.now();
export function open(rules:Rules){
  const {zone,weekly,holidays,closures}=rules.schedule,now=time(rules);
  const d=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',
    day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now).map(p=>[p.type,p.value]));
  const date=[d.year,d.month,d.day].join('-'),minutes=+d.hour*60+Number(d.minute);
  const today=weekly[new Date(date+'T00:00Z').getUTCDay()];
  return !!today&&!holidays.includes(date)&&!closures.some(([a,b])=>a<=now&&now<b)
    &&[today.order,today.delivery].every(w=>w.some(([a,b])=>a<=minutes&&minutes<b));
}
export const identifier=(id:unknown):id is string=>typeof id==='string'&&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export type Selection={id:string;qty:string;revision:string};
export type RequestBody={id:string;cart:string;replaces?:string;lines:Selection[]};
export function selection(x:any):RequestBody{
  if(Array.isArray(x?.lines))check(x.lines.length<=32,'line limit');
  check(identifier(x?.id)&&identifier(x.cart)&&Array.isArray(x.lines)&&x.lines.length>0&&x.lines.length<=32,'cart');
  const lines=x.lines.map(({id,qty,revision}:Selection)=>{
    check(typeof id==='string'&&id.length>0&&id.length<=96&&typeof qty==='string'
      &&/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/.test(qty)&&Number(qty)>0
      &&typeof revision==='string'&&/^[a-f0-9]{64}$/.test(revision),'line');
    return {id,qty,revision};
  });
  if('replaces' in x)check(identifier(x.replaces)&&x.replaces!==x.id,'unsupported terms');
  check(Object.keys(x).every(k=>['id','cart','lines','replaces'].includes(k))&&
    x.lines.every((l:Selection)=>Object.keys(l).length===3),'unsupported terms');
  return {id:x.id,cart:x.cart,lines,...(x.replaces?{replaces:x.replaces}:{})};
}

export function withDeals(cards:Card[],rules:Rules){
  const result:(Card&{taxParts?:TaxComponent[]})[]=[...cards];
  for(const deal of rules.offers??[]){
    if(time(rules)<deal.from||time(rules)>=deal.until)continue;
    const components=deal.components.map(l=>({...l,card:cards.find(p=>p.id===l.id)}));
    if(!components.length||components.some(l=>!l.card))continue;
    const bundle=priceChannelBundle(deal.channel,'online',components.map(l=>({...l,unitPrice:Number(l.card!.price)})),
      new Map(cards.map(p=>[p.id,Number(p.available)])),['bundle',null,null,deal.price]);
    if(!bundle)continue;
    const taxable=components.find(c=>c.card!.taxRate)?.card;
    const taxParts=taxable?components.map(c=>({id:c.id,quantity:c.quantity,
      unitPrice:Number(c.card!.price),rate:c.card!.taxRate??0})):undefined;
    if(taxParts){
      // Never offer an unallocatable price as a tax-inclusive or discounted sale.
      try{hybridAmount({id:deal.id,price:bundle.finalSubtotal.toFixed(2),taxParts,taxInclusive:taxable!.taxInclusive},1)}
      catch{continue}
    }
    result.push({...(taxParts?{taxParts,taxInclusive:taxable!.taxInclusive}:{}),id:'deal-'+deal.id,name:'Bundle · '+components.map(c=>c.quantity+' × '+c.card!.name).join(', '),
      category:'Offers',unit:'bundle',ratio:1,increment:'1',maximum:null,price:bundle.finalSubtotal.toFixed(2),
      revision:digest(JSON.stringify([deal,components.map(c=>c.card!.revision)])),image:null,sha:null,
      available:String(bundle.available)});
  }
  return result;
}
export function productIds(body:RequestBody,rules:Rules){
  return [...new Set(body.lines.flatMap(l=>rules.offers?.find(o=>'deal-'+o.id===l.id)?.components.map(c=>c.id)??[l.id]))].sort();
}
const hundred=(n:string)=>Math.round(Number(n)*100);
export function quote(body:RequestBody,cards:Card[],rules:Rules){
  const offered=withDeals(cards,rules);
  const amounts=new Map<string,number>();
  const items=body.lines.map(l=>{
    const p=offered.find(x=>x.id===l.id);
    check(p&&p.revision===l.revision,'reconfirm');
    const qty=hundred(l.qty);
    check(qty>0&&qty%hundred(p.increment)===0,'increment');
    const components=rules.offers?.find(o=>'deal-'+o.id===l.id)?.components??[{id:l.id,quantity:1}];
    for(const part of components)amounts.set(part.id,(amounts.get(part.id)??0)+part.quantity*qty);
    const amount=hundred(p.price)*qty;
    check(Number.isSafeInteger(amount),'amount');
    return {...l,name:p.name,price:p.price,unit:p.unit,ratio:p.ratio,...hybridAmount(p,Number(l.qty))};
  });
  const allocation=[...amounts.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,n])=>{
    const p=cards.find(x=>x.id===id);
    check(p&&n%hundred(p.increment)===0&&n<=hundred(p.available)
      &&(!p.maximum||n<=Number(p.maximum)*100+1e-7),'stock or limit');
    return {id,base:(n*p.ratio/100).toFixed(2)};
  });
  const subtotal=items.reduce((acc,l)=>acc+l.amount,0);
  check(Number.isSafeInteger(subtotal),'amount');
  return {items,allocation,subtotal};
}
