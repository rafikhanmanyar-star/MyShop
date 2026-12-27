import React from 'react'
import {render,screen,cleanup,fireEvent} from '@testing-library/react'
import {afterEach,expect,it,vi} from 'vitest'
import {MemoryRouter} from 'react-router-dom'
import Movements from '../inventory/StockMovements'
import Payments from './PaymentsListView'
const store=vi.hoisted(()=>({movements:[] as any[],items:[],warehouses:[{id:'main',code:'W'}],loadMovements:vi.fn()}))
vi.mock('../../../context/InventoryContext',()=>({useInventory:()=>store}))
vi.mock('../../../config/edition',()=>({getSetupStatus:()=>({hybridOrders:true}),hasFeature:()=>false,IS_STANDALONE:false}))
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()})
function downloads(){
 const files:Blob[]=[]
 vi.stubGlobal('URL',class extends URL {
  static createObjectURL(blob:any){files.push(blob);return 'blob:report'}
  static revokeObjectURL(){}
 })
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{})
 return async (name:string)=>{
  fireEvent.click(screen.getByRole('button',{name}))
  const result=await new Promise<string>((resolve,reject)=>{
   const reader=new FileReader()
   reader.onload=()=>resolve(String(reader.result))
   reader.onerror=()=>reject(reader.error)
   reader.readAsText(files.pop()!)
  })
  return result.trim().split(/\r?\n/)
 }
}
it('C movements full, partial and hash search, business and source links, counts and all thirteen CSV lines',async()=>{
 const exportRows=downloads()
 const rows=store.movements
 function add(businessRef:string,type:string,...qty:number[]){
   qty.forEach((q,i)=>rows.push({id:String(rows.length),warehouseId:'main',itemId:String(i),itemName:['Garden milk','Breakfast tea','Last'][i],
     quantity:q,type,timestamp:new Date(Date.UTC(2026,11,19,5,0,rows.length)).toISOString(),warehouseOnHand:[3,4,1][i],
     businessRef,referenceId:'id-'+businessRef}))
 }
 add('UAT-PB-01','Purchase',12,10,1)
 add('H-A645ED59','Hybrid pickup',-2,-1)
 add('H-F3C4ED59','Hybrid pickup',-1)
 add('H-F3C4ED59','Hybrid return',1)
 add('H-A4509942','Hybrid pickup',-3,-2)
 add('H-473AF515','Hybrid pickup',-3,-2)
 add('SALE-1797685021469','Sale',-1,-1)
 render(<MemoryRouter><Movements/></MemoryRouter>)
 const search=screen.getByRole('searchbox',{name:'Search movements'})
 for(const [key,short,count,route] of [['H-473AF515','473AF515',2,'/order-center?kind=cart&order='],['SALE-1797685021469','1797685021469',2,'/accounting/source/sale/'],['UAT-PB-01','PB-01',3,'/accounting/source/purchases/']] as const){
  for(const q of [key,short,'#'+key,'#'+short,'id-'+key]){
   fireEvent.change(search,{target:{value:q}})
   expect(document.querySelectorAll('tbody tr')).toHaveLength(count)
   for(const a of screen.getAllByRole('link',{name:key}))expect(a).toHaveAttribute('href',route+'id-'+key)
  }
 }
 fireEvent.change(search,{target:{value:''}})
 const csv=(await exportRows('Export')).slice(1).map(l=>l.split(','))
 expect(csv.length).toBe(13)
 expect(csv.filter(r=>r[1]==='Garden milk').map(r=>+r[7])).toEqual([12,10,9,10,7,4,3])
 expect(csv.every(r=>r[9]==='id-'+r[8])).toBe(true)
 for(const [label,count] of [['Hybrid pickup',7],['Hybrid return',1],['Returns',1],['Sales',2],['Purchases',3]] as const){
   fireEvent.click(screen.getByRole('button',{name:label}))
   expect((await exportRows('Export')).length).toBe(count+1)
 }
})
it('C payment register search and CSV match reference, supplier, source and signed total with no writes',async()=>{
 const exportRows=downloads()
 const action=vi.fn()
 const payment={id:'p1',payment_date:'2026-12-21',amount:1000,reference:'Ref-Dec21',allocated_bill_numbers:'UAT-PB-01'}
 render(<Payments payments={[payment,{...payment,id:'p2',amount:300,reference:'Other',allocated_bill_numbers:'X'}]}
  loading={false} supplierName={()=> 'Al-Noor, A'} accountLabel={()=> 'Bank'} onConfirm={action} onRecord={action} onEdit={action} onReverse={action}/>)
 fireEvent.click(screen.getByText('All'))
 fireEvent.change(screen.getByLabelText('Search payments'),{target:{value:'pb-01'}})
 expect(screen.queryByText('Other')).toBeNull()
 const csv=await exportRows('Export payments')
 expect(csv).toHaveLength(2)
 expect(csv[1]).toContain('"Al-Noor, A"')
 expect(csv[1]).toContain('Ref-Dec21')
 expect(csv[1]).toContain('UAT-PB-01')
 expect(csv[1]).toContain('Bank')
 expect(csv[1]).toContain('1000')
 fireEvent.click(screen.getByText('Clear search'))
 expect(screen.getByText('Other')).toBeVisible()
 expect(action).not.toHaveBeenCalled()
})

import QuickPay from './QuickPayDialog'
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{id:'a',role:'admin'}})}))
vi.mock('../../corrections/CashSourcePicker',()=>({default:()=>null}))
it('C cancelled payment does not write and stale sources cannot submit',()=>{
 const form={paymentDate:'2026-12-19',amount:1,notes:'',chartAccountId:'cash'}
 const submit=vi.fn(),close=vi.fn()
 const props={form,bill:{id:'b',balance_due:935},done:false,sharing:false,paying:false,vendorName:'A',
   onClose:close,onSubmit:submit,onFormChange:vi.fn(),onShareBill:vi.fn(),onSendConfirmation:vi.fn(),
   payFromAccounts:[{id:'cash',funding_type:'Cash',code:'11101',name:'Cash'},{id:'bank',code:'11102',name:'Bank'}]}
 const view=render(<QuickPay {...props}/>)
 expect(screen.getByText(/Defaults to bill date/)).toBeVisible()
 expect(screen.getByText('Cash leaves the drawer on payment.')).toBeVisible()
 view.rerender(<QuickPay {...props} form={{...form,cashSource:{safe:true}}}/>)
 // UAT25 D-06: the safe is named as the source, not a generic "no drawer outflow".
 expect(screen.getByText('Paid from Cash in Safe (owner note required). Drawer unchanged.')).toBeVisible()
 view.rerender(<QuickPay {...props} form={{...form,cashSource:{safe:true},chartAccountId:'bank'}}/>)
 expect(screen.getByText('Record payment').closest('button')).toBeDisabled()
 view.rerender(<QuickPay {...props} payFromAccounts={props.payFromAccounts.slice(1)}/>)
 fireEvent.click(screen.getByText('Record payment').closest('button')!)
 fireEvent.click(screen.getByText('Cancel'))
 expect(close).toHaveBeenCalledTimes(1)
 expect(submit).not.toHaveBeenCalled()
})
