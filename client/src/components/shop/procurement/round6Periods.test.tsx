import React from 'react'
import {render, screen, within, fireEvent, cleanup} from '@testing-library/react'
import {it, expect, vi, afterEach, beforeEach} from 'vitest'
import Inventory from './InventoryValuationReport'
import Payments from './PaymentsListView'

beforeEach(() => {
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(new Date('2026-12-31T23:59:00+05:00'))
  vi.stubGlobal('ResizeObserver',class{observe(){} unobserve(){} disconnect(){}})
})
afterEach(() => {cleanup();vi.useRealTimers();vi.unstubAllGlobals()})
it('C9 all 501 valuation items are reachable in order, including the last row, search and reset', () => {
  const items=Array.from({length:501},(_,i)=>({
    id:'s'+i, sku:'TEST-'+String(i).padStart(4,'0'), name:'Synthetic '+i,
    quantity_on_hand:1+i%5,unit:'pcs',unit_cost:2.5,total_value:2.5*(1+i%5)
  }))
  const onExportCsv=vi.fn()
  render(<Inventory data={{items,totalValue:items.reduce((s,i)=>s+i.total_value,0)}} onExportCsv={onExportCsv}/>)
  const viewport=screen.getByLabelText('Valuation results')
  expect(screen.queryByRole('button',{name:'Next page'})).not.toBeInTheDocument()
  expect(document.querySelectorAll('tbody tr')).toHaveLength(100)
  for(let page=0;page<5;page++)fireEvent.scroll(viewport)
  const rows=Array.from(document.querySelectorAll('tbody tr'))
  expect(rows).toHaveLength(501)
  for(const [i,tr] of rows.entries()){
    const item=items[i]
    expect(tr.children[2].textContent).toBe(item.sku)
    expect(tr.children[3]).toHaveTextContent(item.quantity_on_hand+' pcs')
    expect(tr.children[5]).toHaveTextContent(item.total_value.toFixed(2))
  }
  const search=screen.getByRole('searchbox')
  fireEvent.change(search,{target:{value:'test-0500'}})
  expect(document.querySelectorAll('tbody tr')).toHaveLength(1)
  expect(screen.getByText('TEST-0500')).toBeVisible()
  fireEvent.click(screen.getAllByRole('button',{name:'Export'})[0])
  expect(onExportCsv).toHaveBeenCalledWith([items[500]])
  onExportCsv.mockClear()
  fireEvent.change(search,{target:{value:'missing sku'}})
  expect(screen.getByText('No rows match your filters.')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Clear search'}))
  expect(screen.getByText('TEST-0000')).toBeVisible()
  expect(screen.queryByRole('button',{name:'Previous'})).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'SKU'}))
  fireEvent.click(screen.getByRole('button',{name:'SKU'}))
  expect(document.querySelector('tbody tr')!.children[2]).toHaveTextContent('TEST-0500')
  fireEvent.click(screen.getAllByRole('button',{name:'Export'})[0])
  expect(onExportCsv).toHaveBeenCalledTimes(1)
  expect(onExportCsv).toHaveBeenCalledWith([...items].reverse())
})
it('C11 period selection and year rollover on reopen keep funding references and signed reversal totals', () => {
  const dec={id:'d',payment_date:'2026-12-31',amount:1000,reference:'DEC',allocated_bill_numbers:'UAT-PB-01',account:'Safe 11106'}
  const jan={id:'j',payment_date:'2027-01-01',amount:500,reference:'JAN',correction_status:'reversed',account:'Bank'}
  const reversal={...jan,id:'j2',amount:-500,reference:'JAN-R',correction_status:'reversal'}
  const nov={id:'n',payment_date:'2026-11-30',amount:42,reference:'NOV',account:'Cash 11101'}
  const props={payments:[jan,reversal,dec,nov],loading:false,supplierName:()=> 'Vendor A',accountLabel:(p:any)=>p.account,
    onRecord:vi.fn(),onEdit:vi.fn(),onReverse:vi.fn(),onConfirm:vi.fn()}
  const view=render(<Payments {...props}/>)
  const total=()=>document.querySelector('tfoot')!.textContent!.replace(/[ ,]/g,'')
  expect(screen.getByText('DEC').closest('tr')).toHaveTextContent('Safe 11106')
  expect(screen.getByText('UAT-PB-01')).toBeVisible()
  expect(total()).toMatch(/1payment.*1000/)
  fireEvent.click(screen.getByText('Last month'))
  expect(screen.getByText('NOV')).toBeVisible()
  expect(screen.queryByText('DEC')).toBeNull()
  expect(total()).toMatch(/1payment.*42/)
  fireEvent.click(screen.getByText('All'))
  expect(total()).toMatch(/4payments.*1042/)
  view.unmount()
  vi.setSystemTime(new Date('2027-01-01T00:01:00+05:00'))
  render(<Payments {...props}/>)
  expect(screen.queryByText('DEC')).toBeNull()
  expect(screen.getByText('JAN')).toBeVisible()
  expect(screen.getByText('JAN-R')).toBeVisible()
  expect(total()).toMatch(/2payments[^1-9]*0/)
  expect(screen.queryByText('Edit')).toBeNull()
  expect(screen.queryByText('Reverse')).toBeNull()
  fireEvent.click(screen.getByText('Last month'))
  expect(within(screen.getByTestId('supplier-payments-list')).getByText('DEC')).toBeVisible()
  expect(screen.getByText('Voucher').closest('button')).toBeDisabled()
  for(const fn of [props.onConfirm,props.onRecord,props.onEdit,props.onReverse])expect(fn).not.toHaveBeenCalled()
})
