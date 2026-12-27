import SourceView from '../corrections/SourceView'
import {sourceDocumentLink} from '../corrections/sourceDocument'
import {useEffect,useState} from 'react'
import Modal from '../ui/Modal'
import {reportsApi} from '../../services/reportsApi'

export type Target={key:string;ref:string}
export const money=(v:unknown)=>Number(v).toLocaleString('en-PK',{minimumFractionDigits:2,maximumFractionDigits:2})
const titles:Record<string,string>={'cash_shift/register-activity':'Register receipts','cash_shift/cashier-performance':'Cashier receipts','financial/trial-balance':'Account ledger','financial/ledger-reports':'Posted journal','sales/receipt-register':'Receipt'}
const sum=(lines:any[],field:string)=>lines.reduce((n,r)=>n+Math.round(Number(r[field])*100),0)/100
type Props={target:Target;from:string;to:string;branch:string|null;close:()=>void;push:(t:Target)=>void;canReadSales:boolean}
export function ReportTrace({target,from,to,branch,close,push,canReadSales}:Props){
 const [data,setData]=useState<any>()
 const [query,setQuery]=useState('')
 const {key,ref}=target
 useEffect(()=>{
   const controller=new AbortController()
   const [category,slug]=key.split('/')
   setData(undefined)
   reportsApi.trace(category,slug,ref,from,to,branch,controller.signal).then(d=>{
     if(!controller.signal.aborted)setData(d)
   }).catch(()=>{if(!controller.signal.aborted)setData(null)})
   return ()=>controller.abort()
 },[key,ref,from,to,branch])
 const {account,rows,journal,lines,sale,items,receipts,handover}=data??{}
 const linked=journal?.source_id&&journal.source_module!=='POS'&&sourceDocumentLink(journal.source_module,journal.source_id)?.to.match(/^\/accounting\/source\/(\w+)\//)
 const [showSource,setShowSource]=useState(false)
 const order=sale?.order_id||handover?.order_id
 const display=order?'H-'+order.slice(0,8).toUpperCase():''
 const viewReceipt=(id:string)=>push({key:'sales/receipt-register',ref:id})
 return <Modal reportView isOpen size="xl" title={titles[key]??'Report detail'} onClose={close}>
  <button onClick={close} className="text-brand underline">← Back</button>
  {data===undefined?<p role="status">Loading…</p>:!data?<p role="alert">Record unavailable in this period or outside your access. Return to the report and retry.</p>:<>
   <p className="text-xs text-fg-muted">{from} to {to} · {data.tz} · PKR</p>
   {account&&<>
    <h3 className="font-semibold">{account.code} · {account.name}</h3>
    <p>Opening {money(account.opening)} · Debit {money(sum(rows,'debit'))} · Credit {money(sum(rows,'credit'))} · Closing {money(account.closing)}</p>
    <p className="text-xs">Full period · debit minus credit. Search hides rows only.</p>
    <input className="input my-2" aria-label="Find ledger entry" placeholder="Find ledger entry" value={query} onChange={e=>setQuery(e.target.value)}/>
    <div className="overflow-auto max-h-[46vh]"><table className="table-modern trace-table">
     <thead><tr><th>Effective</th><th>Reference</th><th>Debit</th><th>Credit</th><th>Running</th></tr></thead>
     <tbody>{rows.map((r,i)=>[r.reference,r.effective,r.debit,r.credit].join(' ').toLowerCase().includes(query.trim().toLowerCase())&&
      <tr key={i} className="cursor-pointer" onClick={()=>push({key:'financial/ledger-reports',ref:r.id})}>
       <td>{r.effective}</td><td><button className="text-brand underline break-all">{r.reference||'Open journal'}</button></td>
       <td>{money(r.debit)}</td><td>{money(r.credit)}</td><td>{money(Number(account.opening)+Number(r.movement))}</td>
      </tr>)}</tbody>
    </table></div>
    {!rows.length&&<p>No movement in this period.</p>}
   </>}
   {journal&&<>
    <h3 className="font-semibold">{journal.source_module||'Journal'} · {sale?'Sales invoice '+(display||sale.sale_number):handover?'Rider handover '+display:journal.reference||'Posted entry'}</h3>
    <p>Effective {journal.effective} · Recorded {journal.recorded}</p>
    <p className="break-all">{journal.description===journal.reference&&display?'Stored narration matches the audit reference.':journal.description||'No narration recorded'}</p>
    <div className="overflow-auto"><table className="table-modern trace-table">
     <thead><tr><th>Account</th><th>Name</th><th>Debit</th><th>Credit</th></tr></thead>
     <tbody>{lines.map((l,i)=><tr key={i}><td>{l.code}</td><td>{l.name}</td><td>{money(l.debit)}</td><td>{money(l.credit)}</td></tr>)}
      <tr className="font-semibold"><td colSpan={2}>Total</td><td>{money(sum(lines,'debit'))}</td><td>{money(sum(lines,'credit'))}</td></tr>
     </tbody></table></div>
    {sale&&canReadSales?<button className="text-brand underline" onClick={()=>viewReceipt(sale.id)}>View receipt · {display||sale.sale_number}</button>:handover?<details><summary>View rider receipt · {display}</summary>
       <p>{handover.received} · {money(handover.amount)} · Session {handover.shift_id.slice(0,8).toUpperCase()}</p></details>
     :linked?<><button className="text-brand underline" aria-expanded={showSource} onClick={()=>setShowSource(v=>!v)}>View source document</button>
     {showSource&&<SourceView embedded={{kind:linked[1],id:journal.source_id}}/>}</>:<p>Source unavailable. No accessible linked document in this scope.</p>}
    <details><summary>Audit reference</summary><p className="break-all">{journal.reference} · Journal {journal.id} · Source {journal.source_id||'unrecorded'}</p></details>
   </>}
   {receipts&&<>
    <h3>{receipts[0].label} · {receipts[0].channel}</h3>
    <p>Completed {receipts.filter(r=>r.status==='Completed'&&r.correction_status!=='reversal').length} · Revenue {money(sum(receipts.filter(r=>r.status==='Completed'),'grand_total'))} · Voids {receipts.filter(r=>r.status==='Void').length}</p>
    <table className="table-modern trace-table"><thead><tr><th>Issued</th><th>Receipt</th><th>Status</th><th>PKR</th></tr></thead>
     <tbody>{receipts.map(r=><tr key={r.id}><td>{r.issued}</td><td><button className="text-brand underline break-all" onClick={()=>viewReceipt(r.id)}>{r.sale_number}</button></td>
      <td>{r.correction_status||r.status}</td><td>{money(r.grand_total)}</td></tr>)}</tbody>
    </table>
   </>}
   {items&&sale&&<>
    <h3 className="font-semibold break-all">{sale.sale_number} · {sale.status}</h3>
    <p>{sale.issued} · {sale.payment_method}</p>
    {sale.order_id&&<p>Order {display} · {sale.order_id}</p>}
    <table className="table-modern trace-table"><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead>
     <tbody>{items.map((l,i)=><tr key={i}><td>{l.name||'Item unavailable'}</td><td>{Number(l.quantity)}</td><td>{money(l.unit_price)}</td><td>{money(l.subtotal)}</td></tr>)}</tbody>
    </table>
    <p>Total {money(sale.grand_total)} · Recorded payment {money(sale.total_paid)} · Change {money(sale.change_due)}</p>
   </>}
  </>}
 </Modal>
}
