// Hybrid returns can remain local. The signed bridge history covers posted
// invoices only. Keep that subtotal separate from a reconciled shop balance.
export function postedInvoices(orders:any[],month:number,year:number){
  const invoices=new Map<string,string>(),sales=new Set<string>(),ids=new Set<string>();
  const prefix=year+'-'+String(month).padStart(2,'0')+'-';
  let cents=0;
  for(const o of orders){
    if(o.status!=='Delivered')continue;
    const ticket=o.dispatch?.ticket;
    if(!o.id||!o.invoice||!ticket?.sale||!/^\d{4}-\d\d-\d\d$/.test(ticket.businessDate)||o.state!=='accepted')return null;
    const amount=Math.round(o.grand_total*100);
    if(!Number.isSafeInteger(amount)||amount<=0||!o.items?.length||
      amount!==o.items.reduce((n:number,x:any)=>n+Number(x.amount),0))return null;
    const identity=JSON.stringify([o.id,ticket.sale,ticket.businessDate,amount]);
    if(invoices.has(o.invoice)){
      if(invoices.get(o.invoice)!==identity)return null;
      continue;
    }
    if(ids.has(o.id)||sales.has(ticket.sale))return null;
    ids.add(o.id);sales.add(ticket.sale);invoices.set(o.invoice,identity);
    if(ticket.businessDate.startsWith(prefix))cents+=amount;
  }
  return cents/100;
}
