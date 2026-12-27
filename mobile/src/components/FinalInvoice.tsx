import {useState} from 'react'
import {finalInvoice} from '../services/bridge'
import {getMobileSession} from '../services/mobileSession'
import {documentReference} from '../../../server/shared/documentReference'

type Doc={id:string;invoice:string;day:string;challan:string;total:number;collected:number;discount:number;tax:number;
  items:{name:string;qty:string;unit:string;amount:number;price:string}[]}
const money=(n:number)=>'PKR '+(n/100).toFixed(2)
function lines(doc:Doc,shop:string){
  return [shop ? 'Sales invoice · '+shop : 'Sales invoice',doc.invoice,doc.day+'   ·   H-'+doc.id.slice(0,8).toUpperCase(),
    'Delivery challan '+documentReference(doc.challan),'',
    ...doc.items.flatMap(l=>[l.name,l.qty+' '+l.unit+' × '+l.price+'    '+money(l.amount)]),
    '', 'Discount included   '+money(doc.discount),'Tax included   '+money(doc.tax),
    'Total   '+money(doc.total),'Collected   '+money(doc.collected),
    ...(doc.total!==doc.collected?['Difference under review   '+money(doc.total-doc.collected)]:[])]
}
// Use the browser's font shaping for multilingual shop and product names.
async function download(d:Doc,shop:string,authorized:()=>boolean){
  const {jsPDF}=await import('jspdf')
  const pdf=new jsPDF({unit:'pt',format:'a4'})
  const canvas=document.createElement('canvas')
  canvas.width=1100;canvas.height=1500
  const c=canvas.getContext('2d')!
  let y=0
  const start=()=>{c.fillStyle='white';c.fillRect(0,0,1100,1500);c.fillStyle='#162436';y=60}
  const finish=()=>pdf.addImage(canvas,'PNG',22,24,550,750,undefined,'FAST')
  const line=(s:string)=>{
    if(y>1440){finish();pdf.addPage();start()}
    c.fillText(s,36,y);y+=42
  }
  start()
  lines(d,shop).forEach((s,i)=>{
    c.font=i===0?'bold 38px sans-serif':'28px sans-serif'
    let part=''
    for(const ch of s){if(c.measureText(part+ch).width>1010){line(part);part=''}part+=ch}
    line(part)
  })
  finish()
  if(!authorized())throw Error('Session changed')
  pdf.save(d.invoice+'.pdf')
}
export function FinalInvoice({slug,id,number,shopName}:{slug:string;id:string;number:string;shopName?:string|null}){
  const label=shopName?.trim() || ''
  const shop=label.toLowerCase()===slug.toLowerCase() || /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(label) ? '' : label
  const [doc,setDoc]=useState<Doc|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState(false)
  const [owner]=useState(()=>getMobileSession(slug)?.customerId)
  async function open(action:'view'|'print'|'download'){
    setBusy(true);setError(false)
    try{
      const token=getMobileSession(slug)?.token
      const allowed=()=>!!owner&&!!token&&getMobileSession(slug)?.customerId===owner&&getMobileSession(slug)?.token===token
      const d:Doc=await finalInvoice(slug,id)
      if(!allowed()||d.id!==id||d.invoice!==number)throw Error()
      if(action==='download')await download(d,shop,allowed)
      else if(action==='print'){
        const frame=document.createElement('iframe')
        frame.style.cssText='position:fixed;width:1px;height:1px;bottom:0;right:0;border:0'
        document.body.appendChild(frame)
        const page=frame.contentDocument!
        page.body.style.cssText='font:14px/1.65 sans-serif;white-space:pre-wrap;overflow-wrap:anywhere'
        page.body.textContent=lines(d,shop).join('\n')
        setTimeout(()=>frame.remove(),60000)
        frame.contentWindow!.print()
      }else setDoc(d)
    }catch{setError(true);setDoc(null)}finally{setBusy(false)}
  }
  return <div style={{marginBlock:12}}>
    <button className="btn btn-outline" disabled={busy} onClick={()=>doc?setDoc(null):open('view')}>{doc?'Close invoice':'View invoice'}</button>
    {doc&&owner===getMobileSession(slug)?.customerId&&<section aria-label="Final invoice">
      <div style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',paddingBlock:12,lineHeight:1.65}}>{lines(doc,shop).join('\n')}</div>
      <button className="btn btn-primary" disabled={busy} onClick={()=>open('download')}>Download PDF</button>
      <button className="btn btn-outline" disabled={busy} onClick={()=>open('print')}>Print invoice</button>
    </section>}
    {error&&<p role="alert">Invoice unavailable. Check your connection and sign in to this shop.</p>}
  </div>
}
