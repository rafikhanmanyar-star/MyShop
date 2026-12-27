import React, {useState} from 'react'
import {useAuth} from '../../../../context/AuthContext'
import {roleHasReportPermission} from '../../../../lib/reportPermissions'
import {downloadCsv,printRegister,RegisterSearch,useRegister} from '../../../reports/RegisterControls'

type Props<T>={
  name:string
  period:string
  headers:string[]
  rows:T[]
  fields:(row:T)=>unknown[]
  totalColumns?:number[]
  renderCells?:(row:T)=>React.ReactNode
}

export default function AccountingRegister<T>({name,period,headers,rows,fields,totalColumns=[],renderCells}:Props<T>){
  const {user}=useAuth()
  const [term,setTerm]=useState('')
  const query=term.trim().toLowerCase()
  const matches=query?rows.filter(r=>fields(r).some(x=>String(x??'').toLowerCase().includes(query))):rows
  const view=useRegister(matches,fields,JSON.stringify([term,period]))
  const totals=totalColumns.map(i=>{
    const sum=matches.reduce((value,row)=>value+Number(fields(row)[i]),0)
    return headers[i]+' '+(Number.isFinite(sum)?sum.toFixed(2):'Unavailable')
  })
  const summary=[period,matches.length+' records',...totals].join(' · ')
  const documentRows=()=>[headers,...view.all.map(r=>fields(r).map(v=>String(v??'')))]
  return <>
    <div className="flex flex-wrap items-center gap-3 p-3 text-sm">
      <RegisterSearch name={name} value={term} change={setTerm}/>
      <button type="button" onClick={()=>{setTerm('');view.resetSort()}}>Reset list</button>
      {roleHasReportPermission(user?.role,'reports.export')&&<>
        <button type="button" disabled={!matches.length} onClick={()=>downloadCsv(name+'-'+period+'.csv',documentRows())}>Export CSV</button>
        <button type="button" disabled={!matches.length} onClick={()=>printRegister(name+' · '+summary,documentRows())}>Print list</button>
      </>}
      <p role="status">{summary}</p>
    </div>
    <div {...view.scroll} aria-label={name+' results'}>
      <table className="w-full min-w-[640px] text-left text-sm" aria-label={name}>
        <thead className="sticky top-0 z-10 bg-surface-2 text-xs text-fg-muted"><tr>
          {headers.map((h,i)=><th key={i} className={'px-4 py-2 '+(totalColumns.includes(i)?'text-right':'')}>{view.header(i,h)}</th>)}
        </tr></thead>
        <tbody>
          {!matches.length&&<tr><td className="p-4" colSpan={headers.length}>No matching records</td></tr>}
          {view.visible.map((r,i)=><tr key={(r as any)?.id??i} data-register-row className="border-b border-border last:border-0">
            {renderCells?renderCells(r):fields(r).map((v,j)=><td key={j} className="px-4 py-2">{String(v??'')}</td>)}
          </tr>)}
        </tbody>
      </table>
    </div>
  </>
}
