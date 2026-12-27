import React from 'react'
import {it,expect,vi,afterEach} from 'vitest'
import {fireEvent,screen,render,act,cleanup} from '@testing-library/react'
import {MemoryRouter,Route,Routes} from 'react-router-dom'
import Page from './ApprovalsPage'
import Source from '../../components/corrections/SourceView'
import {JournalDrawer} from '../../components/shop/accounting/ledger/JournalDrawer'
const env=vi.hoisted(()=>({user:{id:'1',role:'admin'},requests:vi.fn(),held:vi.fn(),orders:vi.fn(),sales:vi.fn(),bill:vi.fn()}))
vi.mock('../../context/AuthContext',()=>({useAuth:()=>env}))
vi.mock('../../config/edition',()=>({getSetupStatus:()=>({hybridOrders:true}),hasFeature:()=>true}))
vi.mock('../../components/shell/pageTitle',()=>({useSetPageTitle:()=>{}}))
vi.mock('../../services/correctionsApi',()=>({correctionsApi:{requests:env.requests},CORRECTIONS_CHANGED_EVENT:'changed'}))
vi.mock('../../services/shopApi',()=>({shopApi:{getSales:env.sales},heldSalesApi:{list:env.held},shiftsApi:{},procurementApi:{getPurchaseBillById:env.bill},khataApi:{},expensesApi:{}}))
vi.mock('../../services/hybridOrderCenter',()=>({readOrders:env.orders,cash:(n:number)=>'PKR '+n/100,reference:(o:any)=>o.id}))
vi.mock('./ApprovalDetail',()=>({default:()=>null}))
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks()})
it('A parent queue keeps independent COD, expense corrections and resolved history while held reads fail and recover', async()=>{
 vi.useFakeTimers()
 const order={id:'H-TEST',subtotal:104000,dispatch:{stage:'invoiced',ticket:{invoice:'SALE-123',difference:4000,handed:100000,businessDate:'2026-12-19'},proof:{collected:100000}},receipts:[{amount:100000,at:'2026-12-21'}]}
 const before=JSON.stringify(order)
 env.requests.mockResolvedValueOnce([]).mockResolvedValue([{status:'pending',id:'c',entity:'expense',reason:'Review utilities',requestedAt:'2026-12-21'}])
 env.held.mockRejectedValueOnce(Error('503')).mockResolvedValue([{id:'old',status:'declined',grandTotal:500,saleNumber:'DECLINED-1',resolution:{reason:'Not received'}}])
 env.orders.mockResolvedValue({orders:[order]})
 const view=()=> <MemoryRouter><Page/></MemoryRouter>
 const ui=render(view())
 await act(async()=>{})
 expect(screen.getByRole('alert')).toHaveTextContent('unavailable')
 expect(screen.getByText('No correction requests are waiting')).toBeVisible()
 expect(screen.queryByText(/nothing is waiting/i)).toBeNull()
 expect(screen.getByText(/Short PKR 40/)).toBeVisible()
 await act(async()=>{await vi.advanceTimersByTimeAsync(61000)})
 expect(env.held).toHaveBeenCalledTimes(3)
 expect(screen.getByText(/Review utilities/)).toBeVisible()
 fireEvent.click(screen.getByText(/Resolved held sales/))
 expect(screen.getByText('DECLINED-1')).toBeVisible()
 fireEvent.click(screen.getByText(/H-TEST.*short/i))
 expect(screen.getByText(/Rider cash settled/)).toBeVisible()
 expect(screen.getByText(/No adjustment posted/)).toBeVisible()
 env.user.role='pos_cashier'
 env.requests.mockResolvedValue([{id:'old',action:'edit',entity:'expense',status:'rejected',requestedAt:'2026-12-20',reason:'Submitted',decisionReason:'Invalid evidence'}])
 await act(async()=>{ui.rerender(view())})
 expect(screen.queryByText(/H-TEST/)).toBeNull()
 expect(screen.queryByText('DECLINED-1')).toBeNull()
 expect(screen.getByText('Invalid evidence')).toBeVisible()
 expect(JSON.stringify(order)).toBe(before)
})
it('A journal source opens the matching counter sale without reverse or mutation, Back, denial and Escape',async()=>{
 const entry:any={sourceModule:'POS',sourceId:'s1',date:'2026-12-21',status:'Posted',reference:'J1',lines:[{accountCode:'11101',debit:430,credit:0},{accountCode:'41001',credit:430,debit:0}]}
 const sale={id:'s1',saleNumber:'SALE-TEST',grandTotal:430,totalPaid:500,changeDue:70}
 const before=JSON.stringify([entry,sale])
 env.sales.mockResolvedValueOnce([sale]).mockRejectedValueOnce(Error('denied'))
 const edit=vi.fn(),close=vi.fn()
 render(<MemoryRouter><Routes><Route path="/" element={<JournalDrawer entry={entry} open isAdmin onEdit={edit} onClose={close}/>}/><Route path="/accounting/source/:kind/:id" element={<Source/>}/></Routes></MemoryRouter>)
 for(const denied of [false,true]){
  const link=screen.getByRole('link',{name:/Open source document/})
  expect(link).toHaveAttribute('href','/accounting/source/sale/s1')
  fireEvent.click(link)
  await screen.findByText(denied?/access restricted/:/Tendered 500.*Change 70/)
  expect(screen.queryByText(/Reverse|Correct…/)).toBeNull()
  fireEvent.click(screen.getByText('Back to journal'))
 }
 fireEvent.keyDown(window,{key:'Escape'})
 expect(close).toHaveBeenCalledTimes(1)
 expect(edit).not.toHaveBeenCalled()
 expect(env.sales).toHaveBeenCalledTimes(2)
 expect(JSON.stringify([entry,sale])).toEqual(before)
})

it('uses the canonical purchase reference and business date in source details even when creation was later',async()=>{
 env.bill.mockResolvedValueOnce({id:'one',bill_number:'PB-007',bill_date:'2026-12-18',created_at:'2026-12-19',total_amount:2020})
 render(<MemoryRouter initialEntries={['/purchases/one']}><Routes><Route path="/:kind/:id" element={<Source/>}/></Routes></MemoryRouter>)
 expect(await screen.findByText('PB-007')).toBeVisible()
 expect(env.bill).toHaveBeenCalledWith('one')
 expect(screen.getByRole('button',{name:'Copy invoice ID PB-007'})).toBeVisible()
 expect(screen.getByText(/2026-12-18/)).toBeVisible()
 expect(screen.queryByText(/2026-12-19/)).toBeNull()
})
