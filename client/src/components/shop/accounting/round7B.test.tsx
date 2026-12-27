import React from 'react'
import {it,expect,vi,afterEach} from 'vitest'
import {render,fireEvent,screen,within,cleanup,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
const v=vi.hoisted(()=>({
 accounts:Array.from({length:501},(_,i)=>({id:String(i),code:String(10000+i),name:'Asset '+i,type:'Asset',balance:i})),
 journalEntries:[{id:'j',date:'2026-12-21',reference:'JOURNAL-LAST',lines:[{accountId:'500',debit:430,credit:0}]}],
 get:vi.fn(),change:vi.fn(),branches:[],bankAccounts:[]
}))
vi.mock('../../../context/AccountingContext',()=>({useAccounting:()=>v}))
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{role:'admin'}})}))
vi.mock('../../../context/BranchContext',()=>({useBranch:()=>v}))
vi.mock('../../../services/shopApi',()=>({accountingApi:{getJournalEntriesPage:v.get}}))
vi.mock('../../ui/ConfirmDialog',()=>({useConfirm:()=>v.change}))
vi.mock('../../ui/Toast',()=>({useToast:()=>({})}))
vi.mock('./ledger/LedgerTransactionCard',()=>({LedgerTransactionCard:({entry}:any)=><span>{entry.reference}</span>}))
import Chart from './ChartOfAccounts'
import GL from './GeneralLedger'
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()})
it('B account 501 full search, matched preview and both links leave the adjacent account alone',()=>{
 const open=vi.fn()
 render(<MemoryRouter><Chart onLedger={open}/></MemoryRouter>)
 const search=screen.getByRole('searchbox',{name:'Search accounts'})
 fireEvent.change(search,{target:{value:'10500'}})
 const row=within(screen.getByText('10500').closest('tr')!)
 fireEvent.click(row.getByLabelText('Expand'))
 expect(screen.getByText(/JOURNAL-LAST/)).toHaveTextContent('Dr 430')
 fireEvent.click(screen.getByText('View all transactions for this account'))
 fireEvent.click(row.getByLabelText('Actions'))
 fireEvent.click(screen.getByText('View Transactions'))
 expect(open.mock.calls).toEqual([['500'],['500']])
 fireEvent.click(screen.getByText('Clear search'))
 expect(screen.getAllByLabelText('Expand').length).toBeLessThan(501)
 const scroller=screen.getByLabelText('Account list')
 for(let step=0;step<11;step++)fireEvent.scroll(scroller)
 const last=within(screen.getByText('10500').closest('tr')!)
 fireEvent.click(last.getByLabelText('Actions'))
 expect(screen.queryByText(/JOURNAL-LAST/)).toBeNull()
 expect(screen.getAllByLabelText('Expand')).toHaveLength(501)
 expect(v.change).not.toHaveBeenCalled()
})
it('B journal read failure and inconsistent pages never imply empty, retry loads 501 and exports the last posting',async()=>{
 const all=Array.from({length:501},(_,i)=>({id:'j'+i,date:'2026-12-21',reference:'REF-'+i,lines:[{accountId:'500',debit:1,credit:0}],selectedLine:{opening:i,debit:1,credit:0,closing:i+1}}))
 let bad=true,duplicate=true
 v.get.mockImplementation(async({page,limit})=>{
   if(bad)throw Error('offline')
   const items=all.slice((page-1)*limit,page*limit)
   if(page===2 && duplicate){duplicate=false;return {total:all.length,items:[all[0]]}}
   return {total:all.length,items}
 })
 let download:any
 const blobs:Blob[]=[]
 vi.stubGlobal('URL',class extends URL{static createObjectURL(_:any){return ''}static revokeObjectURL(){}})
 vi.spyOn(URL,'createObjectURL').mockImplementation((b:any)=>{blobs.push(b);return 'blob:lab'})
 vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{})
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{})
 render(<MemoryRouter><GL initialAccountId="500" onExportCsvReady={fn=>{download=fn}} onRequestManualJournal={()=>{}}/></MemoryRouter>)
 await screen.findByText(/Journal entries unavailable/)
 download?.()
 expect(blobs.length).toBe(0)
 bad=false
 fireEvent.click(screen.getByText('Retry'))
 await waitFor(()=>expect(duplicate).toBe(false))
 await screen.findByText(/Journal entries unavailable/)
 download?.()
 expect(blobs.length).toBe(0)
 fireEvent.click(screen.getByText('Retry'))
 await screen.findByText('REF-0')
 expect(screen.queryByText('REF-500')).toBeNull()
 download()
 const csv=await new Promise<string>(resolve=>{const r=new FileReader();r.onload=()=>resolve(String(r.result));r.readAsText(blobs[0])})
 expect(csv).toContain('REF-500')
 const scroller=screen.getByLabelText('Ledger results')
 for(let i=0;i<6;i++)fireEvent.scroll(scroller)
 await waitFor(()=>expect(screen.getByText('REF-500')).toBeVisible(),{timeout:3000})
 expect(screen.getByText(/Before 500\.00/)).toHaveTextContent('Balance 501.00')
 expect(v.get.mock.calls.every(([p])=>p.accountId==='500'&&p.limit<=500)).toBe(true)
})
