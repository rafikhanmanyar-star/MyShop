import React,{useEffect,useRef,useState} from 'react'
import Modal from '../../ui/Modal'
import {apiClient} from '../../../services/apiClient'
import {shopApi} from '../../../services/shopApi'
import {useAuth} from '../../../context/AuthContext'
import {useInventory} from '../../../context/InventoryContext'

const send=(action:string,args:object={})=>apiClient.post<any>('/shop/inventory/count',{action,...args})
export function CountReview({isOpen,onClose}:{isOpen:boolean;onClose:()=>void}){
 const {user}=useAuth()
 const store=useInventory()
 const [sites,setSites]=useState<any[]>([]),[site,setSite]=useState('')
 const [rows,setRows]=useState<any[]>([]),[drafts,setDrafts]=useState<any[]>([])
 const [review,setReview]=useState<any>(null)
 const [error,setError]=useState(''),[busy,setBusy]=useState(false)
 const active=useRef(false)
 async function run(f:()=>Promise<void>){
   if(active.current)return
   active.current=true;setBusy(true);setError('')
   try{await f()}catch(e:any){setError(e.response?.data?.error||e.error||e.message||'Check the count and try again.')}
   finally{active.current=false;setBusy(false)}
 }
 useEffect(()=>{
   if(isOpen)void run(async()=>{
     setSite('');setRows([]);setReview(null);setSites(await shopApi.getWarehouses());setDrafts(await send('list'))
   })
 },[isOpen,user?.id])
 function change(x:any,patch:object){
   setRows(list=>list.map(a=>a===x?{...x,...patch,selected:true}:a))
 }
 function open(d:any){
   setReview(d);setSite(d.warehouse_id);setRows(d.lines.map((x:any)=>({...x,selected:true})))
 }
 const btn='rounded border px-3 py-2 text-sm disabled:opacity-50'
 return <Modal isOpen={isOpen} onClose={onClose} title="Inventory audit wizard" size="lg">
   {error&&<p role="alert" className="text-danger">{error}</p>}
   <fieldset disabled={busy} className="space-y-3">
    <label>Location <select className="input" disabled={!!review} value={site} onChange={e=>{
      const next=e.target.value
      setSite(next);setRows([])
      if(next)void run(async()=>setRows(await send('book',{site:next})))
    }}>
     <option value="">Select location</option>{sites.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
    </select></label>
    {!review&&drafts.length>0&&<label>Saved counts <select value="" className="input" onChange={e=>{const d=drafts.find(x=>x.id===e.target.value);if(d)open(d)}}>
     <option value="">Review a draft</option>{drafts.map(d=><option key={d.id} value={d.id}>{sites.find(s=>s.id===d.warehouse_id)?.name} · {new Date(d.created_at).toLocaleString()} · {d.lines.length} items</option>)}
    </select></label>}
    <p>{review?.results?'Review complete':review?'Review every line before posting. Network requires a different approver for a variance.':'Enter actual quantities. Blank means uncounted. Only selected items are saved.'}</p>
    <div className="max-h-[48vh] overflow-auto">
    <table className="table-modern w-full"><thead className="sticky top-0 bg-card"><tr><th>Item</th><th>Book</th><th>Physical</th><th>Variance / value</th><th>Reason</th></tr></thead>
    <tbody>{rows.map(x=>{
      const values=x.lots.length?x.lots.map((_:any,i:number)=>x.lotCounts?.[i]):[x.physical]
      const complete=values.every((n:any)=>n!=null&&n!=='')
      const delta=complete?Number((values.reduce((s:number,v:any)=>s+Number(v),0)-x.book).toFixed(4)):null
      return <tr key={x.product}>
        <td>{!review&&<input aria-label={'Count '+x.sku} type="checkbox" checked={!!x.selected} onChange={e=>{const selected=e.target.checked;setRows(rows.map(y=>y===x?{...x,selected}:y))}}/>} {x.name} · {x.sku} ({x.unit})</td>
        <td>{x.book}</td>
        <td>{values.map((v:any,i:number)=><label className="block" key={i}>{x.lots[i]&&x.lots[i].batch+' ('+x.lots[i].book+')'}
          <input className="input" aria-label={x.sku+' quantity '+(i+1)} type="number" step="0.0001" min="0" disabled={!!review} value={v??''} onChange={e=>{
            const copy=[...values];copy[i]=e.target.value;change(x,x.lots.length?{lotCounts:copy}:{physical:e.target.value})
          }}/></label>)}</td>
        <td>{delta==null?'Uncounted':delta+' / '+(delta*x.cost).toFixed(2)} {review?.results?.find((y:any)=>y.product===x.product)?.status}</td>
        <td><input className="input" disabled={!!review} value={x.reason||''} aria-label={x.sku+' reason'} onChange={e=>change(x,{reason:e.target.value})}/></td>
      </tr>
    })}</tbody></table></div>
    {!review?<button type="button" className={btn} disabled={!rows.some(x=>x.selected)} onClick={()=>run(async()=>{
      const result=await send('draft',{site,rows:rows.filter(x=>x.selected)})
      setDrafts([result,...drafts]);open(result)
    })}>Save draft and preview</button>:<>
      {!review.results&&<button className={btn} onClick={()=>setReview(null)}>Revise as new draft</button>}
      {!review.results&&user?.role==='admin'&&<button className={btn} onClick={()=>run(async()=>{
        if(!window.confirm('Confirm the reviewed count and post all applicable adjustments?'))return
        const done=await send('confirm',{id:review.id,confirmed:true})
        open(done);setDrafts(drafts.filter(x=>x.id!==done.id))
        await store.refreshItems({force:true})
      })}>Confirm reviewed count</button>}
    </>}
   </fieldset>
 </Modal>
}
