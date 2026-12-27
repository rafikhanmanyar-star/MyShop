import CopyInvoice from '../ui/CopyInvoice';
import React,{useEffect,useState} from 'react';
import {useParams,useNavigate} from 'react-router-dom';
import {expensesApi,procurementApi,khataApi,shopApi} from '../../services/shopApi';

async function load(kind:string,id:string) {
  if(!/^[\w-]+$/.test(id))throw Error();
  switch(kind){
    case 'sale': return (await shopApi.getSales()).find(s=>s.id===id);
    case 'sales_return': return shopApi.getSalesReturn(id);
    case 'expense': return expensesApi.getById(id);
    case 'khata_payment': return (await khataApi.getLedger()).find(s=>s.id===id);
    case 'purchases': {
      try {const bill=await procurementApi.getPurchaseBillById(id); if(bill)return bill}
      catch(e:any){if((e.status??e.response?.status)!==404)throw e}
      return procurementApi.getSupplierPaymentById(id);
    }
  }
}
export default function SourceView({embedded}:{embedded?:{kind:string;id:string}}={}){
  const params=useParams(),back=useNavigate();
  const {kind='',id=''}=embedded??params;
  const [value,setValue]=useState<any>();
  useEffect(()=>{
    let active=true;
    setValue(undefined);
    load(kind,id).then(data=>{if(active)setValue({kind,id,data})},()=>{if(active)setValue({kind,id})});
    return ()=>{active=false};
  },[kind,id]);
  if(!value||value.id!==id||value.kind!==kind)return <p>Loading source…</p>;
  const d=value.data;
  // Procurement returns the stored column names. Never infer a bill number from a route or a UUID.
  const billNumber=d?.billNumber??d?.bill_number;
  const invoice=d?.saleNumber??billNumber;
  const title=invoice??d?.returnNumber??d?.return_number??d?.reference??d?.description??'Reference unavailable';
  return <article className="max-w-3xl m-auto p-6 space-y-4 overflow-auto">
    {!embedded&&<button className="print:hidden underline" onClick={()=>back(-1)}>Back to journal</button>}
    <h1 className="text-xl font-bold">Source document · Read-only</h1>
    {!d?<p role="alert">Document unavailable or access restricted.</p>:<>
      <h2 className="break-words">{title}<CopyInvoice value={invoice}/></h2>
      <p>{d.billDate??d.bill_date??d.createdAt??d.created_at??d.date} · {d.paymentMethod??d.payment_method} · {d.status}</p>
      {(d.items??[]).map((i:any,k:number)=><p key={k}>{i.productName??i.product_name??i.name} × {i.quantity} · {i.subtotal??i.amount??i.total}</p>)}
      <strong>Amount · {d.grandTotal??d.totalReturnAmount??d.totalAmount??d.total_amount??d.amount??'Unavailable'}</strong>
      {d.totalPaid!=null&&<p>Tendered {d.totalPaid} · Change {d.changeDue}</p>}
      <div><button className="print:hidden underline" onClick={()=>window.print()}>Print details</button></div>
    </>}
  </article>
}
