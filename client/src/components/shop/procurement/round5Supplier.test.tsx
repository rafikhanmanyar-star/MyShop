import React from 'react'
import {render,screen,fireEvent,cleanup} from '@testing-library/react'
import {it,expect,vi,afterEach} from 'vitest'
import Ledger from './SupplierLedgerReport'

afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks()})
it('C7 single supplier unpaid age versus payment interval, then exported movement and remaining balance',async()=>{
 vi.useFakeTimers({toFake:['Date']})
 vi.setSystemTime(new Date('2026-12-20T12:00:00+05:00'))
 vi.stubGlobal('ResizeObserver',class{observe(){}unobserve(){}disconnect(){}})
 const blobs:Blob[]=[]
 const url=globalThis.URL
 vi.stubGlobal('URL',class extends url{
   static createObjectURL(file:Blob){blobs.push(file);return 'blob:lab'}
   static revokeObjectURL(){}
 })
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{})
 const shop={supplier_id:'s',supplier_name:'Vendor A'}
 const bill={...shop,id:'b',bill_number:'UAT-PB-01',bill_date:'2026-12-19',total_amount:2065,due_date:null,balance_due:2065}
 const {rerender}=render(<Ledger data={{purchases:[bill],payments:[],outstandingBySupplier:{s:2065}}}/>)
 expect(screen.getByText('Average age of unpaid bills').parentElement).toHaveTextContent('1 day')
 expect(screen.queryByText(/spacing/)).toBeNull()
 const csv=async()=>{
  fireEvent.click(screen.getByRole('button',{name:'More actions'}))
  fireEvent.click(screen.getByText('Export CSV'))
  const text=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(String(reader.result))
    reader.onerror=reject
    reader.readAsText(blobs.pop()!)
  })
  return text.trim().split('\n').slice(1)
 }
 expect(await csv()).toEqual(['"Vendor A","2026-12-19",2065,0,2065,"PENDING","purchase","UAT-PB-01","b","s","Unavailable","Due date not set"'])
 vi.setSystemTime(new Date('2026-12-21T12:00:00+05:00'))
 const payment={...shop,id:'pay',reference:'Ref-1',payment_date:'2026-12-21',amount:1000}
 rerender(<Ledger data={{purchases:[{...bill,balance_due:1065,paid_amount:1000}],payments:[payment],allocations:[{purchase_bill_id:"b",supplier_payment_id:"pay",amount:1000}],outstandingBySupplier:{s:1065}}}/>)
 expect(await csv()).toEqual(['"Vendor A","2026-12-21",0,1000,1065,"RECONCILED","payment","Ref-1","pay","s","b 1000",""','"Vendor A","2026-12-19",2065,0,2065,"PENDING","purchase","UAT-PB-01","b","s","pay 1000","Due date not set"'])
})
