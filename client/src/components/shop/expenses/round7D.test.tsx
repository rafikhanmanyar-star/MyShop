import React from 'react'
import {afterEach,vi,expect,it} from 'vitest'
import {screen,fireEvent,render,cleanup,waitFor} from '@testing-library/react'
import Expense from './ExpenseFormModal'
const save=vi.hoisted(()=>vi.fn())
vi.mock('../../../components/shell/reachability',()=>({useSaveBlocked:()=>null}))
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{role:'admin',id:'owner'}})}))
vi.mock('../../../services/expenseSyncService',()=>({createExpenseOfflineFirst:save}))
vi.mock('../../../config/edition',()=>({hasFeature:()=>true}))
vi.mock('../../../services/shopApi',()=>({
 expensesApi:{uploadAttachment:(...args:any[])=>upload(...args),getCategories:async()=>[{id:'s',name:'Salaries',accountId:'electric'}]},
 accountingApi:{getAccounts:async()=>[
  {id:'cost',type:'Expense',code:'50000',name:'Cost of Sales'},
  {id:'electric',expense_visible:true,expense_eligible:true,type:'Expense',code:'61003',name:'Electricity'},
  {id:'draw',type:'Equity',name:'Drawings'}]},
 shopApi:{getBankAccounts:async()=>[
  {id:'drawer',name:'Main',account_type:'Cash'},{id:'bank',name:'Bank',account_type:'Bank'}]}
}))
afterEach(()=>{cleanup();vi.useRealTimers();save.mockReset()})
const fill=(node:HTMLElement,value:string)=>fireEvent.change(node,{target:{value}})
it('D no implicit Cost of Sales or safe note on next expense, Cancel makes no writes',async()=>{
 const close=vi.fn()
 const view=render(<Expense isOpen onClose={close}/>)
 await screen.findByText(/61003/)
 expect(screen.getByLabelText('Paid from')).toHaveValue('')
 fill(screen.getByLabelText('Paid from'),'drawer')
 expect(screen.queryByText('Drawings')).toBeNull();expect(screen.queryByText(/Cost of Sales/)).toBeNull()
 expect(screen.getAllByRole('combobox')[0]).toHaveValue('')
 fireEvent.click(screen.getByLabelText(/From the safe/))
 fill(screen.getByLabelText('Why from the safe?'),'Duplicate invoice')
 // UAT25 MD-06: typed data now asks before it is discarded; the user chooses Discard.
 const ask=vi.fn(()=>true);vi.stubGlobal('confirm',ask)
 fireEvent.click(screen.getByText('Cancel'))
 await vi.waitFor(()=>expect(close).toHaveBeenCalled())
 expect(ask).toHaveBeenCalledTimes(1)
 vi.unstubAllGlobals()
 view.rerender(<Expense isOpen={false} onClose={close}/>)
 view.rerender(<Expense isOpen onClose={close}/>)
 await screen.findByText(/61003/)
 expect(screen.getByLabelText('Paid from')).toHaveValue('')
 fill(screen.getByLabelText('Paid from'),'drawer')
 expect(screen.getByLabelText(/From the drawer/)).toBeChecked()
 expect(screen.queryByDisplayValue('Duplicate invoice')).toBeNull()
 expect(save).not.toHaveBeenCalled()
})
it('D failed expense keeps dated draft, explicit funding switch, retry saves only selected head and bank',async()=>{
 save.mockResolvedValueOnce({error:'Unavailable link'}).mockResolvedValueOnce({synced:true})
 const close=vi.fn(),done=vi.fn()
 const view=render(<Expense isOpen onClose={close} onSaved={done}/>)
 await screen.findByText(/61003/)
 expect(screen.getByLabelText('Paid from')).toHaveValue('')
 fill(screen.getByLabelText('Paid from'),'drawer')
 fill(screen.getAllByRole('combobox')[0],'electric')
 fill(screen.getByRole('spinbutton'),'125.25')
 fill(screen.getByPlaceholderText('bill / receipt no.'),'REF21')
 fill(view.container.ownerDocument.querySelector('input[type=date]')! as HTMLElement,'2026-12-19')
 fireEvent.click(screen.getByLabelText(/From the safe/))
 fill(screen.getByLabelText(/Paid to/),' Electric Co ')
 fill(screen.getByLabelText('Why from the safe?'),'Power bill')
 fireEvent.click(screen.getByRole('button',{name:/Save/}))
 await screen.findByText('Unavailable link')
 expect(close).not.toHaveBeenCalled()
 expect(save.mock.calls[0][0]).toMatchObject({cashSource:{safe:true,note:'Power bill'}})
 expect(screen.getByDisplayValue('125.25')).toBeVisible()
 fill(screen.getByLabelText('Paid from'),'bank')
 expect(screen.queryByLabelText('Why from the safe?')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:/Save/}))
 await waitFor(()=>expect(done).toHaveBeenCalledTimes(1))
 expect(save.mock.calls[1][0]).toMatchObject({payeeName:'Electric Co',amount:125.25,referenceNumber:'REF21',expenseDate:'2026-12-19',paymentAccountId:'bank',accountId:'electric'})
 expect(save.mock.calls[1][0]).not.toHaveProperty('cashSource')
 expect(close).toHaveBeenCalledTimes(1)
})

import Recurrence from './ExpenseRecurringTab'
vi.mock('../../../services/apiClient',()=>({apiClient:{get:async()=>[
 {id:'a',categoryId:'s',categoryName:'Salaries',payeeName:'Lab worker',paymentAccountId:'bank',description:'December payroll',frequency:'monthly',amount:100,nextRunDate:'2026-12-31',autoGenerate:false},
 {id:'b',categoryId:'s',categoryName:'Salaries',description:'Weekend',frequency:'weekly',amount:125,nextRunDate:'2027-01-01',autoGenerate:false},
 {id:'c',categoryId:'s',categoryName:'Salaries',description:'Annual',frequency:'yearly',amount:150,nextRunDate:'2027-12-31',autoGenerate:false}
]}}))
it('D Dec 31 reminder and new year, Post now prefills only, cancel preserves the reminder',async()=>{
 vi.useFakeTimers({toFake:['Date']})
 vi.setSystemTime(new Date('2026-12-31T12:00:00+05:00'))
 render(<Recurrence/>)
 await screen.findByText('due today')
 expect(screen.getByText('due in 1 d')).toBeVisible()
 expect(screen.getByText('upcoming')).toBeVisible()
 fireEvent.click(screen.getAllByText('Post now')[0])
 await screen.findByDisplayValue('December payroll')
 await screen.findByDisplayValue('Lab worker')
 expect(screen.getAllByRole('combobox')[1]).toHaveValue('bank')
 expect(screen.getAllByRole('combobox')[1]).toBeDisabled()
 expect(screen.getAllByText('Post now')).toHaveLength(1)
 expect(screen.getByDisplayValue('100')).toBeVisible()
 expect(screen.getAllByRole('combobox')[0]).toHaveValue('electric')
 fireEvent.click(screen.getByText('Cancel'))
 expect(screen.getByText('due today')).toBeVisible()
 expect(save).not.toHaveBeenCalled()
})

const upload=vi.hoisted(()=>vi.fn())
it('R8 receipt selection is local until save. Failed upload, retry, lost response and one bound photo',async()=>{
 vi.stubGlobal('URL',Object.assign(URL,{createObjectURL:()=> 'blob:preview',revokeObjectURL:vi.fn()}))
 try {
  upload.mockRejectedValueOnce(Error('Photo retry')).mockResolvedValue({attachmentUrl:'/uploads/expense/.r8-lab.png'})
  save.mockResolvedValueOnce({error:'Lost acknowledgement'}).mockResolvedValueOnce({synced:true})
  const done=vi.fn()
  render(<Expense isOpen onClose={vi.fn()} onSaved={done}/>)
  await screen.findByText(/61003/)
 expect(screen.getByLabelText('Paid from')).toHaveValue('')
 fill(screen.getByLabelText('Paid from'),'drawer')
  fill(screen.getAllByRole('combobox')[0],'electric')
  fill(screen.getByRole('spinbutton'),'25')
  const file=new File(['test'],'receipt.png',{type:'image/png'})
  for(let i=0;i<2;i++)fireEvent.change(screen.getByLabelText('Receipt photo'),{target:{files:[file]}})
  expect(screen.getAllByAltText('Receipt preview')).toHaveLength(1)
  expect(upload).not.toHaveBeenCalled()
  const submit=()=>fireEvent.click(screen.getByRole('button',{name:/Save/}))
  submit()
  await screen.findByText('Photo retry')
  expect(save).not.toHaveBeenCalled()
  submit()
  await screen.findByText('Lost acknowledgement')
  submit()
  await waitFor(()=>expect(done).toHaveBeenCalledTimes(1))
  expect(upload).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[0][0].attachmentUrl).toBe('/uploads/expense/.r8-lab.png')
  expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
 }finally{vi.unstubAllGlobals()}
})
