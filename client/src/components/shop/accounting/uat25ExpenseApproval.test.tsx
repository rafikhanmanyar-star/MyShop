import React from 'react'
import {it,expect,vi,afterEach} from 'vitest'
import {render,fireEvent,screen,within,cleanup,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
// UAT25 MD-03: the owner or accountant approves (or withdraws) an expense head from the chart, with a note.
const v=vi.hoisted(()=>({
 accounts:[
  {id:'a1',code:'81005',name:'Other Expenses',type:'Expense',balance:0,level:4,isActive:true,expenseEligible:false},
  {id:'a2',code:'61002',name:'Rent Expense',type:'Expense',balance:0,level:4,isActive:true,expenseEligible:true},
  {id:'a3',code:'51001',name:'Cost of Goods Sold',type:'Expense',balance:0,level:4,isActive:true,expenseEligible:false},
  {id:'a4',code:'11101',name:'Cash on Hand',type:'Asset',balance:0,level:4,isActive:true},
 ],
 journalEntries:[],refreshAccounts:vi.fn(async()=>{}),approve:vi.fn(async()=>({})),success:vi.fn(),branches:[],bankAccounts:[]
}))
vi.mock('../../../context/AccountingContext',()=>({useAccounting:()=>v}))
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{role:'accountant'}})}))
vi.mock('../../../services/shopApi',()=>({accountingApi:{setExpenseApproval:v.approve}}))
vi.mock('../../ui/ConfirmDialog',()=>({useConfirm:()=>vi.fn()}))
vi.mock('../../ui/Toast',()=>({useToast:()=>({success:v.success,error:vi.fn()})}))
import Chart from './ChartOfAccounts'
afterEach(()=>{cleanup();vi.clearAllMocks()})
const menuOf=(code:string)=>{const row=within(screen.getByText(code).closest('tr')!);fireEvent.click(row.getByLabelText('Actions'));return row}

it('offers Approve on an unapproved expense head and needs a note before sending',async()=>{
 render(<MemoryRouter><Chart/></MemoryRouter>)
 menuOf('81005')
 fireEvent.click(screen.getByText('Approve for expenses'))
 fireEvent.click(screen.getByRole('button',{name:'Approve'}))
 expect(await screen.findByRole('alert')).toHaveTextContent('at least 5 characters')
 expect(v.approve).not.toHaveBeenCalled()
 fireEvent.change(screen.getByLabelText('Note for the audit trail'),{target:{value:'Accountant approved'}})
 fireEvent.click(screen.getByRole('button',{name:'Approve'}))
 await waitFor(()=>expect(v.approve).toHaveBeenCalledWith('a1',true,'Accountant approved'))
 expect(v.refreshAccounts).toHaveBeenCalled()
})

it('offers Withdraw on an approved head and shows it as approved; cost of sales and assets get no approval action',()=>{
 render(<MemoryRouter><Chart/></MemoryRouter>)
 expect(within(screen.getByText('61002').closest('tr')!).getByTestId('expense-entry-approved')).toBeInTheDocument()
 menuOf('61002')
 expect(screen.getByText('Withdraw expense approval')).toBeInTheDocument()
 cleanup()
 render(<MemoryRouter><Chart/></MemoryRouter>)
 menuOf('51001')
 expect(screen.queryByText('Approve for expenses')).toBeNull()
 cleanup()
 render(<MemoryRouter><Chart/></MemoryRouter>)
 menuOf('11101')
 expect(screen.queryByText('Approve for expenses')).toBeNull()
})
