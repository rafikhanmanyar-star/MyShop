import React,{useEffect,useRef,useState} from 'react';
import {Copy} from 'lucide-react';

export default function CopyInvoice({value}:{value?:string|null}){
  const [state,setState]=useState<'idle'|'copied'|'manual'>('idle');
  const field=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(state==='manual')field.current?.select();
    if(state!=='copied')return;
    const timer=setTimeout(()=>setState('idle'),1800);
    return ()=>clearTimeout(timer);
  },[state]);
  useEffect(()=>setState('idle'),[value]);
  if(!value)return null;
  return <span className="inline-flex items-center gap-1 print:hidden" onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}>
    <button type="button" title="Copy invoice ID" aria-label={'Copy invoice ID '+value}
      className="rounded p-1 text-brand hover:bg-surface-2 focus:ring-2" onClick={async()=>{
        try{await navigator.clipboard.writeText(value);setState('copied')}
        catch{setState('manual')}
      }}><Copy className="size-4"/></button>
    <span role="status">{state==='copied'?'Copied':state==='manual'?
      <label>Copy manually<input ref={field} readOnly value={value} onFocus={e=>e.target.select()}/></label>:null}</span>
  </span>
}
