import React from 'react'
import {it,vi,expect,afterEach} from 'vitest'
import {render,screen,waitFor,fireEvent,cleanup,within} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {AccountingProvider,useAccounting} from './AccountingContext'
import Dashboard from '../components/shop/accounting/AccountingDashboard'

const lab=vi.hoisted(()=>({read:vi.fn(),cache:vi.fn(),write:vi.fn(),online:true}))
vi.mock('../services/shopApi',()=>({accountingApi:{
 getBankBalances:lab.read,getFinancialSummary:async()=>({}),getJournalEntries:async()=>[],
 getAccounts:async()=>[],getSalesBySource:async()=>null,getDailyTrend:async()=>null
}}))
vi.mock('../config/connectivity',()=>({canReachServer:()=>lab.online}))
vi.mock('../services/posOfflineDb',()=>({getTenantId:()=> 'synthetic-cash'}))
vi.mock('../services/accountingSyncService',()=>({getAccountingCache:lab.cache,setAccountingCache:lab.write}))
function Inspect(){
 const {refreshAll,loading}=useAccounting()
 return <><button disabled={loading} onClick={()=>void refreshAll()}>Read again</button><Dashboard/></>
}
const balances=(n:number)=>[
 {id:'a',name:'Counter cash',code:'11101',available:true,balance:n},
 {id:'b',name:'In review',code:'11181',available:false,balance:40},
 {id:'c',name:'In custody',code:'11180',available:false,balance:0}
]
afterEach(()=>{cleanup();vi.resetAllMocks();lab.online=true})
it('D02-10 live to unavailable, cached, explicit refusal, then fresh result without exposing stale balances',async()=>{
 lab.read.mockResolvedValueOnce(balances(3080))
 lab.cache.mockResolvedValue({data:{bankBalances:balances(430)}})
 render(<MemoryRouter><AccountingProvider><Inspect/></AccountingProvider></MemoryRouter>)
 const total=()=>screen.getByText('Available cash & bank').closest('tr')!
 const button=()=>screen.getByText('Read again')
 await screen.findByText('Counter cash')
 expect(total()).toHaveTextContent('3,080.00')
 expect(within(screen.getByText('In review').closest('tr')!).getByText(/Excluded from available cash/)).toBeVisible()
 expect(lab.write).toHaveBeenCalledTimes(1)
 for(const status of [503,403,0]){
   lab.online=status!==0
   if(status)lab.read.mockRejectedValueOnce({status,connectivity:status===503})
   fireEvent.click(button())
   await waitFor(()=>expect(button()).toBeEnabled())
   expect(screen.getByText(/Refresh before relying on cash balances/)).toBeVisible()
   expect(screen.queryByText('Available cash & bank')).toBeNull()
   expect(screen.queryByText('Counter cash')).toBeNull()
   expect(lab.write).toHaveBeenCalledTimes(1)
 }
 lab.online=true
 lab.read.mockResolvedValueOnce(balances(3180))
 fireEvent.click(button())
 await screen.findByText('Counter cash')
 expect(total()).toHaveTextContent('3,180.00')
 expect(lab.write).toHaveBeenCalledTimes(2)
 expect(lab.read).toHaveBeenCalledTimes(4)
},15000)
it('D02-10 unavailable without prior cache cannot claim a zero available total',async()=>{
 lab.read.mockRejectedValue({status:503})
 lab.cache.mockResolvedValue(null)
 render(<MemoryRouter><AccountingProvider><Inspect/></AccountingProvider></MemoryRouter>)
 await waitFor(()=>expect(screen.getByText('Read again')).toBeEnabled())
 expect(screen.getByText(/Balances unavailable or no linked accounts/)).toBeVisible()
 expect(screen.queryByText('Available cash & bank')).toBeNull()
 expect(lab.write).not.toHaveBeenCalled()
})
