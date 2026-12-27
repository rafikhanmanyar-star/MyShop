import type {Interim} from '../../../../server/shared/interim'
type Row=(string|number|null)[]
const esc=(s:string|number)=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!))
export function interimRows(r:Row,s:Interim):[string,string|number][]{
 const generated=s.generated
 return [
  ['Branch',s.branch||'Unavailable'],['Terminal',s.terminal||'Unavailable'],['Operator',s.operator||String(r[2])],
  ['Session',String(r[10])],['Business date',String(r[8])],['Opened',String(r[0])],['Live cutoff',s.cutoff],
  ['Generated',generated],['Timezone',s.tz],
  ['Opening cash',Number(r[3])],['Net counter cash',s.counter],['Cash Received from Riders',s.rider],['Khata receipts',s.khata],
  ['Cash refunds',-s.refunds||0],['Paid out',-s.paidOut||0],['Expected in drawer',Number(r[4])],
  ['Counted','Uncounted'],['Variance','Uncounted'],
  ...(s.invoiced==null?[]:[['Information only','Excluded from drawer'],['Hybrid invoiced',s.invoiced],['COD shortage at invoicing',s.shortage??'Unavailable']] as [string,string|number][])
 ]
}
export function interimHtml(shop:string,r:Row,s:Interim){
 const lines=interimRows(r,s).map(([label,value])=>`<tr><td>${esc(label)}</td><td>${esc(typeof value==='number'?value.toLocaleString('en-PK',{minimumFractionDigits:2,maximumFractionDigits:2}):value)}</td></tr>`).join('')
 return `<!doctype html><html><head><meta charset="utf-8"><meta name="myshop-paper-width-mm" content="80">
 <title>Interim X</title><style>@page{margin:0}body{width:72mm;margin:4mm;font:12px/1.32 "Segoe UI",Arial,sans-serif;overflow-wrap:anywhere;color:black}
 h1,p{text-align:center;margin:3px 0}h1{font-size:15px}table{width:100%;border-collapse:collapse}td{padding:2px 0}td+td{text-align:right;padding-left:5px}
 tr:nth-child(10),tr:nth-child(16),tr:nth-child(19){border-top:1px dashed #555;font-weight:bold}
 </style></head><body><h1>${esc(shop)}</h1><p>Interim X · Open · Not final · PKR</p><table>${lines}</table></body></html>`
}
