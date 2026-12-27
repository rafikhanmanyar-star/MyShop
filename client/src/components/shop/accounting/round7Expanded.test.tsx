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

import Chart from './ChartOfAccounts'
import GL from './GeneralLedger'
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()})

import Statements from './FinancialStatements'
it('R2-135/139 nonzero carry and journal totals and canonical link at 501 with actual card', async()=>{
 const items=Array.from({length:501},(_,i)=>{
   const last=i===500,d=last?40:430,full=last?1480:620,other=full-d
   return {id:'j'+i,date:'2026-12-19',reference:'INV-'+i,sourceModule:'POS',sourceId:'sale-'+i,
    lines:[{accountId:'500',debit:d,credit:0},{accountId:'asset',debit:other,credit:0},{accountId:'income',debit:0,credit:full}],
    selectedLine:{opening:10+430*i,debit:d,credit:0,closing:10+430*i+d}}
 })
 v.get.mockImplementation(async({page,limit})=>({items:items.slice((page-1)*limit,page*limit),total:501}))
 render(<MemoryRouter><GL initialAccountId="500" onRequestManualJournal={()=>{}}/></MemoryRouter>)
 const first=await screen.findByText(/Before 10\.00/)
 expect(first).toHaveTextContent(/Debit 430.00.*Credit 0.00.*Balance 440.00.*Full journal/)
 expect(first.parentElement!.textContent).toContain('620')
 const result=screen.getByLabelText('Ledger results')
 for(let i=0;i<7;i++)fireEvent.scroll(result)
 const end=await screen.findByText(/Before 215010\.00/,{},{timeout:7000})
 expect(end).toHaveTextContent(/Debit 40.00.*Credit 0.00.*Balance 215050.00.*Full journal/)
 expect(end.parentElement!.textContent!.replaceAll(',','')).toContain('1480')
 expect(end.parentElement!.querySelector('a')).toHaveAttribute('href','/accounting/source/sale/sale-500')
},18000)
it('R2-159/164 zero suppression carries offsets, loss, child, current and retained earnings separately',()=>{
 Object.assign(v,{accounts:[
  {id:'p',name:'Empty parent',code:'300',type:'Equity',balance:0,totalDebit:0,totalCredit:0},
  {id:'c',name:'Retained earnings',code:'31001',type:'Equity',parentAccountId:'p',balance:50,totalDebit:0,totalCredit:50},
  {id:'n',name:'Drawings negative',code:'31004',type:'Equity',balance:-20,totalDebit:20,totalCredit:0},
  {id:'x',name:'Offsetting',code:'31002',type:'Equity',balance:0,totalDebit:5,totalCredit:5},
  {id:'z',name:'Empty sibling',code:'31005',type:'Equity',balance:0,totalDebit:0,totalCredit:0}],
  totalRevenue:3120,totalCOGS:1320,grossProfit:1800,netMargin:57.69,totalExpenses:0,netProfit:1800,totalAssets:3895,totalLiabilities:2065,totalEquity:1830,receivablesTotal:0})
 render(<Statements/>)
 fireEvent.click(screen.getByText('Balance Sheet'))
 fireEvent.click(screen.getByRole('checkbox',{name:/Hide zero/}))
 expect(screen.queryByText(/Empty sibling/)).toBeNull()
 expect(screen.getByText(/Retained earnings/).parentElement).toHaveTextContent('50')
 expect(screen.getByText(/Current earnings/).parentElement!.textContent!.replaceAll(',','')).toContain('1800')
 expect(screen.getByText(/Drawings negative/)).toBeVisible()
 expect(screen.getByText(/Offsetting/)).toBeVisible()
 expect(document.body.textContent!.replaceAll(',','')).toContain('3895')
})
