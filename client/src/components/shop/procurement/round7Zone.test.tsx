import React from 'react'
import {render,screen,fireEvent,cleanup,act} from '@testing-library/react'
import {it,expect,vi,afterEach} from 'vitest'
import Ledger from './SupplierLedgerReport'
import Aging from './APAgingReport'

afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals()})
const bill={id:'b',supplier_id:'a',supplier_name:'Company',bill_number:'UAT-PB-01',bill_date:'2026-12-19T21:00:00.000Z',due_date:'2026-12-20T00:00:00.000Z',total_amount:1000,balance_due:935}
const data={timeZone:'Asia/Karachi',purchases:[bill],payments:[],outstandingBySupplier:{a:935}}
it('R7-02 Dec 21 00:30 Karachi, pending becomes overdue at shop rollover without moving the due date',()=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true}
  HTMLDialogElement.prototype.close=function(){this.open=false}
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver',class{observe(){}unobserve(){}disconnect(){}})
  vi.setSystemTime(new Date('2026-12-20T18:59:59Z'))
  render(<Ledger data={data}/>)
  expect.soft(screen.queryByText('PENDING')).toBeVisible()
  act(()=>vi.advanceTimersByTime(61000))
  expect.soft(screen.queryByText('OVERDUE')).toBeVisible()
  vi.setSystemTime(new Date('2026-12-20T19:30:00Z'))
  act(()=>window.dispatchEvent(new Event('focus')))
  expect.soft(screen.queryByText('~100.0% overdue')).toBeVisible()
  fireEvent.click(screen.getByText('UAT-PB-01'))
  expect.soft(screen.queryByText('Due Dec 20, 2026')).toBeVisible()
  expect.soft(screen.queryByText(/Company · Dec 20, 2026/)).toBeVisible()
  cleanup()
  const response={timeZone:'Asia/Karachi',rows:[{...bill,bill_id:'b',due_date:'2026-12-20',days_overdue:1}],summary:{days30:935}}
  render(<Aging data={response}/>)
  expect(screen.getByText('2026-12-20')).toBeVisible()
})
