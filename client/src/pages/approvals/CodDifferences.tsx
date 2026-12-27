import React,{useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {getSetupStatus} from '../../config/edition';
import {cash,reference,readOrders,type Ticket} from '../../services/hybridOrderCenter';
import {documentReference} from '../../../../server/shared/documentReference';

export function differences(orders:Ticket[]){
  return orders.flatMap(o=>{
    const d=o.dispatch,t=d?.ticket;
    if(d?.stage!=='invoiced'||!t?.invoice||!t.difference)return [];
    const collected=d.proof?.collected,handed=t.handed??0;
    const verified=collected!=null && Number.isSafeInteger(collected) && collected>=0 && handed>=0 && handed<=collected && (o.receipts??[]).reduce((sum,r)=>sum+r.amount,0)===handed;
    return [{o,t,collected,handed,balance:verified?collected!-handed:null,difference:t.difference}];
  });
}

export default function CodDifferences({compact=false}:{compact?:boolean}){
  const enabled=getSetupStatus()?.hybridOrders;
  const [orders,setOrders]=useState<Ticket[]|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    if(!enabled)return;
    let active=true,seq=0;
    const update=async()=>{
      const current=++seq;
      try{
        const data=await readOrders();
        if(active&&seq===current){setOrders(data.orders);setError(false)}
      }catch{if(active&&seq===current)setError(true)}
    };
    void update();
    window.addEventListener('shop:realtime',update);
    window.addEventListener('app:reconnected',update);
    return ()=>{active=false;window.removeEventListener('shop:realtime',update);window.removeEventListener('app:reconnected',update)};
  },[enabled]);
  if(!enabled)return null;
  if(error||!orders)return <p role="status">{error?'COD differences unavailable':'Checking COD differences…'}</p>;
  const rows=differences(orders);
  const short=rows.reduce((n,r)=>n+Math.max(0,r.difference),0);
  const excess=rows.reduce((n,r)=>n+Math.max(0,-r.difference),0);
  const selected=new URLSearchParams(window.location.search).get('difference');
  return <section className="rounded-xl border p-4 space-y-2">
    <h2 className="font-semibold">COD Differences · All business dates ({rows.length})</h2>
    <p>Short {cash(short)} · Excess {cash(excess)} · Under review</p>
    {!compact&&<details>
      <summary>Deliveries and rider handovers · All available dates</summary>
      <div className="max-h-80 overflow-auto"><table className="w-full text-left text-sm">
        <thead className="sticky top-0 bg-surface-1"><tr>{['Order','Rider','Outcome','Collected','Received by shop','With rider','Difference'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{orders.filter(o=>o.dispatch).map(o=>{
          const d=o.dispatch!,t=d.ticket;
          const rider=o.contact?.riders?.find(r=>r.id===d.rider)?.name;
          const received=o.receipts?.reduce((n,r)=>n+r.amount,0)??0;
          const paid=d.proof?.collected;
          const reconciled=paid!=null&&paid>=received&&received===(t.handed??0);
          return <tr key={o.id} className="border-t"><td>{reference(o)}<br/>{t.businessDate||'—'}</td>
            <td>{rider||'Unavailable'}</td><td>{d.stage==='invoiced'?'Delivered':d.stage==='inspected'?'Failed · Inspected':d.stage}</td>
            <td>{paid==null?'—':cash(paid)}</td><td>{received? <details><summary>{cash(received)}</summary>
              {o.receipts?.map((r,i)=><div key={i}>{new Date(r.at).toLocaleString()} · {cash(r.amount)}</div>)}</details>:'—'}</td>
            <td>{reconciled?cash(paid!-received):'Unverified'}</td>
            <td>{t.difference?cash(Math.abs(t.difference))+(t.difference>0?' short':' excess'):'—'}</td></tr>
        })}</tbody>
      </table></div>
    </details>}
    {compact?<Link className="underline" to="/approvals">Review differences</Link>:rows.map(({o,t,collected,handed,balance,difference})=>
      <details key={o.id} open={selected===o.id} className="border-t py-2">
        <summary>{reference(o)} · {t.businessDate} · {cash(Math.abs(difference))} {difference>0?'short':'excess'}</summary>
        <p>Invoice {documentReference(t.invoice!)} · {cash(o.subtotal)} · Collected {collected==null?'Unknown':cash(collected)}</p>
        <p>Delivered {t.delivered ? new Date(t.delivered).toLocaleString() : 'time unavailable'} · Posted {t.posted ? new Date(t.posted).toLocaleString() : 'time unavailable'}</p>
        <p>Handed over {cash(handed)} · {balance==null?'Receipt verification pending':balance===0?'Rider cash settled':'With rider '+cash(balance)}</p>
        {o.receipts?.map((r,i)=><p key={i}>{new Date(r.at).toLocaleString()} · {cash(r.amount)}</p>)}
        <p>Collection difference pending · No adjustment posted here</p>
      </details>)}
  </section>
}
