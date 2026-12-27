import React from 'react'

function escapeCsvField(v: string) {
  if (/^\s*[=+@-]/.test(v)&&!/^[-+]?\d+(\.\d+)?$/.test(v)) v="'"+v;
  if (/[,"\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function downloadCsv(filename: string, rows: string[][]) {
  const body = rows.map((r) => r.map((c) => escapeCsvField(String(c))).join(',')).join('\r\n');
  const blob = new Blob([body], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function RegisterSearch({name,value,change,hint}:{name:string;value:string;change:(s:string)=>void;hint?:string}){
  const label='Search '+name
  return <div className="flex items-center gap-1 print:hidden">
    <input type="search" aria-label={label} className="input max-w-56 h-9" placeholder={hint||label}
      value={value} onChange={e=>change(e.target.value)} onKeyDown={e=>{
        if(e.key==='Escape' && value){e.preventDefault();e.stopPropagation();change('')}
      }}/>
    {value&&<button type="button" className="text-xs underline" onClick={()=>change('')}>Clear search</button>}
  </div>
}

// Keep complete filtered data for totals and documents, but mount only an overlapping
// window. Anchor to an existing row instead of guessing heights for wrapped journal cards.
export function useRowWindow(count:number, scope:string, chunk=100, initialEnd=chunk) {
  const viewport=React.useRef<HTMLDivElement>(null)
  const [end,setEnd]=React.useState(initialEnd)
  const previousScope=React.useRef({scope,chunk})
  const anchor=React.useRef<{row:Element; top:number}|null>(null)
  const start=Math.max(0,Math.min(count,end)-600)
  React.useLayoutEffect(()=>{
    if(previousScope.current.scope===scope && previousScope.current.chunk===chunk)return
    previousScope.current={scope,chunk}
    anchor.current=null
    setEnd(chunk)
    if(viewport.current)viewport.current.scrollTop=0
  },[scope,chunk])
  React.useLayoutEffect(()=>{
    const saved=anchor.current
    anchor.current=null
    if(saved?.row.isConnected && viewport.current)
      viewport.current.scrollTop+=saved.row.getBoundingClientRect().top-saved.top
  },[start,end])
  const onScroll=(e:React.UIEvent<HTMLDivElement>)=>{
    const v=e.currentTarget
    const down=v.scrollTop+v.clientHeight>=v.scrollHeight-100
    if(!(down&&end<count) && !(start>0 && !down && v.scrollTop<=100))return
    if(start>0 || end+chunk>600){
      const rows=v.querySelectorAll('[data-register-row]')
      const row=rows[down?rows.length-1:0]
      if(row) anchor.current={row,top:row.getBoundingClientRect().top}
    }
    setEnd(n=>down?Math.min(n+chunk,count):Math.max(600,n-chunk))
  }
  const onKeyDown=(e:React.KeyboardEvent<HTMLDivElement>)=>{
    if(e.target!==e.currentTarget||!['Home','End'].includes(e.key))return
    e.preventDefault()
    const last=e.key==='End'
    const v=e.currentTarget
    setEnd(last?count:chunk)
    requestAnimationFrame(()=>{if(viewport.current===v)v.scrollTop=last?v.scrollHeight:0})
  }
  return {start,end,restore:setEnd,scroll:{ref:viewport,tabIndex:0,onScroll,onKeyDown}}
}

export function RegisterOptions({children}:{children:React.ReactNode}){
  return <details className="print:hidden basis-full text-sm" onKeyDown={e=>{
    if(e.key==='Escape' && e.currentTarget.open){
      e.preventDefault()
      e.stopPropagation()
      e.currentTarget.open=false
      e.currentTarget.querySelector('summary')?.focus()
    }
  }}>
    <summary className="w-fit cursor-pointer">Advanced filters</summary>
    <div className="flex flex-wrap gap-2 py-2">{children}</div>
  </details>
}

export function useRegister<T>(rows:T[], fields:(row:T)=>unknown[], scope:string) {
  const [sort,setSort]=React.useState({idx:-1,dir:1})
  const view=useRowWindow(rows.length,JSON.stringify([scope,sort]))
  const header=(idx:number,title:string)=><button type="button" aria-label={title}
    onClick={()=>setSort({idx,dir:sort.idx===idx?-sort.dir:1})}>
    {title}{sort.idx===idx?(sort.dir===1?' ↑':' ↓'):''}</button>
  const all=sort.idx===-1?rows:[...rows].sort((a,b)=>{
    const x=fields(a)[sort.idx],y=fields(b)[sort.idx]
    return sort.dir*(typeof x==='number'&&typeof y==='number'?x-y:String(x??'').localeCompare(String(y??''),undefined,{numeric:true}))
  })
  return {all,visible:all.slice(view.start,view.end),header,resetSort:()=>setSort({idx:-1,dir:1}),
    scroll:{...view.scroll,className:'overflow-auto max-h-[60vh]'}}
}

// Use the complete authorized projection, independent of how far the table has scrolled.
export function printRegister(title:string, rows:unknown[][]){
  const frame=document.createElement('iframe')
  frame.title=title
  frame.style.cssText='position:fixed;left:-10000px;width:800px;height:600px'
  document.body.appendChild(frame)
  try{
    const doc=frame.contentDocument!
    doc.title=title
    const style=doc.createElement('style')
    style.textContent='table{border-collapse:collapse;width:100%;font:10pt sans-serif}th,td{text-align:left;border:1px solid #bbb;padding:4px;overflow-wrap:anywhere}tr{break-inside:avoid}'
    doc.head.appendChild(style)
    doc.body.appendChild(doc.createElement('h3')).textContent=title
    const table=doc.body.appendChild(doc.createElement('table'))
    const head=table.createTHead(), body=table.createTBody()
    rows.forEach((row,i)=>{
      const line=(i?body:head).insertRow()
      for(const cell of row)line.appendChild(doc.createElement(i?'td':'th')).textContent=String(cell??'')
    })
    frame.contentWindow!.print()
  }finally{frame.remove()}
}
