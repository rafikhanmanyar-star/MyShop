import React from 'react'
import {afterEach,vi,expect,it} from 'vitest'
import {screen,fireEvent,render,cleanup,waitFor} from '@testing-library/react'
import Expense from './ExpenseFormModal'
// UAT26 N-3: an expense head with two active categories needs the category chosen; a head with one does not ask.
const save=vi.hoisted(()=>vi.fn())
vi.mock('../../../components/shell/reachability',()=>({useSaveBlocked:()=>null}))
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{role:'admin',id:'owner'}})}))
vi.mock('../../../services/expenseSyncService',()=>({createExpenseOfflineFirst:save}))
vi.mock('../../../config/edition',()=>({hasFeature:()=>false}))
vi.mock('../../../services/shopApi',()=>({
 expensesApi:{uploadAttachment:vi.fn(),getCategories:async()=>[
  {id:'sal',name:'Salaries',accountId:'salary',isSystem:true,isActive:true,hidden:false},
  {id:'gas',name:'QA Gas',accountId:'salary',isSystem:false,isActive:true,hidden:false},
  {id:'old',name:'Old label',accountId:'salary',isSystem:false,isActive:true,hidden:true},
  {id:'rent',name:'Rent',accountId:'rent',isSystem:true,isActive:true,hidden:false}]},
 accountingApi:{getAccounts:async()=>[
  {id:'salary',expense_visible:true,expense_eligible:true,type:'Expense',code:'61001',name:'Salaries Expense'},
  {id:'rent',expense_visible:true,expense_eligible:true,type:'Expense',code:'61002',name:'Rent Expense'}]},
 shopApi:{getBankAccounts:async()=>[{id:'bank',name:'Bank',account_type:'Bank'}]}
}))
afterEach(()=>{cleanup();save.mockReset()})
const fill=(node:HTMLElement,value:string)=>fireEvent.change(node,{target:{value}})

it('asks for the category on a head with two categories, starts on the standard one, and sends the choice',async()=>{
 save.mockResolvedValue({synced:true})
 render(<Expense isOpen onClose={vi.fn()}/>)
 await screen.findByText(/61001/)
 fill(screen.getAllByRole('combobox')[0],'salary')
 const category=await screen.findByLabelText('Category')
 expect(category).toHaveValue('sal')
 expect(screen.queryByRole('option',{name:'Old label'})).toBeNull()
 fill(category,'gas')
 fill(screen.getByLabelText('Paid from'),'bank')
 fill(screen.getByRole('spinbutton'),'40')
 fireEvent.click(screen.getByRole('button',{name:/Save/}))
 await waitFor(()=>expect(save).toHaveBeenCalledTimes(1))
 expect(save.mock.calls[0][0]).toMatchObject({accountId:'salary',categoryId:'gas',amount:40})
})

it('does not ask on a head with one category and sends no category',async()=>{
 save.mockResolvedValue({synced:true})
 render(<Expense isOpen onClose={vi.fn()}/>)
 await screen.findByText(/61002/)
 fill(screen.getAllByRole('combobox')[0],'rent')
 expect(screen.queryByLabelText('Category')).toBeNull()
 fill(screen.getByLabelText('Paid from'),'bank')
 fill(screen.getByRole('spinbutton'),'90')
 fireEvent.click(screen.getByRole('button',{name:/Save/}))
 await waitFor(()=>expect(save).toHaveBeenCalledTimes(1))
 expect(save.mock.calls[0][0]).not.toHaveProperty('categoryId')
})
