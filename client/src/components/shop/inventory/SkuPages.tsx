import React,{useState,useEffect} from 'react'
import type {InventoryItem} from '../../../types/inventory'
import Editor from '../pos/AddOrEditSkuModal'

type Page={item:InventoryItem;dirty:boolean}
type Props={request:InventoryItem|null; consume:()=>void; saved:(item:InventoryItem)=>void}
export default function SkuPages({request,consume,saved}:Props){
 const [pages,setPages]=useState<Page[]>([])
 const [active,setActive]=useState('')
 const [closing,close]=useState('')
 useEffect(()=>{
   if(!request)return
   setPages(old=>old.some(p=>p.item.id===request.id)?old:[...old,{item:request,dirty:false}])
   setActive(request.id)
   consume()
 },[request?.id])
 if(!pages.length)return null
 return <>
   {pages.map(({item})=>{
      const id=item.id
      const remove=()=>{
         setPages(old=>old.filter(p=>p.item.id!==id))
         setActive(current=>current===id?'':current)
         close('')
      }
      return <section key={id} aria-label={'Edit '+item.name}
        className="fixed inset-0 bottom-12 z-40 bg-white" style={{display:active===id?'flex':'none'}}>
        <Editor isOpen initialEditingItem={item} onClose={remove} onItemReady={saved}
          page={{active:active===id,closing:closing===id,cancelClose:()=>close(''),
            dirty:value=>setPages(old=>old.map(p=>p.item.id===id?{...p,dirty:value}:p))}}/>
      </section>
   })}
   <nav aria-label="Open items" className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto bg-slate-900 px-3 text-white"
     style={active?{position:'fixed',bottom:0,left:0,right:0,zIndex:45}:undefined}>
     <button type="button" disabled={!!closing} onClick={()=>setActive('')} aria-pressed={!active}>Stock</button>
     {pages.map(({item,dirty})=><div key={item.id} className="flex shrink-0 items-center gap-1">
       <button type="button" disabled={!!closing} aria-pressed={active===item.id} className={active===item.id?'rounded bg-blue-700 p-2':'p-2'}
         onClick={()=>setActive(item.id)}>{dirty?'* ':''}{item.sku} · {item.name}</button>
       <button type="button" disabled={!!closing} className="p-2" aria-label={'Close '+item.name}
         onClick={()=>{setActive(item.id);close(item.id)}}>×</button>
     </div>)}
   </nav>
 </>
}
