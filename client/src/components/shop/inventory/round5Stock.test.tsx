import React from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {render,screen,fireEvent,cleanup,waitFor} from '@testing-library/react'
import NewAdjustmentDialog from './adjustments/NewAdjustmentDialog'

const {lots,toast}=vi.hoisted(()=>({lots:vi.fn(),toast:vi.fn()}))
vi.mock('../../../services/shopApi',()=>({shopApi:{getAdjustmentLots:lots}}))
vi.mock('../../../config/edition',()=>({IS_STANDALONE:true}))
vi.mock('../../../utils/appToast',()=>({showAppToast:toast}))
vi.mock('../../ui/Modal',()=>({default:({children}:any)=><section>{children}</section>}))
afterEach(()=>{cleanup();vi.resetAllMocks()})

async function prepare(failed=false){
 const save=vi.fn(),close=vi.fn()
 const item={id:'m',sku:'T1',unit:'pcs',name:'Tea',onHand:20,warehouseStock:{a:3,b:17},warehouseReserved:{a:0,b:15}}
 const rows=[{id:'lot1',eligible:true,expiry:'2030-12-31',batch_no:'B001',quantity_remaining:3}]
 if(failed)lots.mockRejectedValueOnce(Error('offline'))
 lots.mockResolvedValue({rows})
 render(<NewAdjustmentDialog items={[item as any]} warehouses={[{id:'a',name:'Main'},{id:'b',name:'Second'}] as any}
   open onClose={close} updateStock={save}/>)
 const pick=screen.getByRole('combobox',{name:'Item'})
 fireEvent.change(pick,{target:{value:'T1'}})
 fireEvent.keyDown(pick,{key:'Enter'})
 if(failed)await screen.findByText(/Batch information unavailable/)
 else await screen.findByText(/B001/)
 const change=(target:HTMLElement,value:string)=>fireEvent.change(target,{target:{value}})
 const edit=(mode:string,value:string,reason:string)=>{
   change(screen.getByLabelText(/Change/),mode)
   change(screen.getByRole('spinbutton'),value)
   change(screen.getByLabelText(/Reason/),reason)
 }
 const button=screen.getByRole('button',{name:'Save adjustment'})
 return {save,close,edit,button,submit:()=>fireEvent.submit(button.closest('form')!),change}
}

it('blocks 4 of 3, distinguishes mismatch and confirms dated lot before 3 to 2 removal',async()=>{
 const {edit,button,save,submit,close}=await prepare()
 edit('Decrease','4','Damaged Goods')
 expect(button).toBeDisabled()
 expect(screen.getByText(/Available at this location 3/)).toBeVisible()
 expect(document.body.textContent).not.toContain('→ -1')
 submit()
 edit('Decrease','1','Found Stock')
 expect(screen.getByText(/matching the direction/)).toBeVisible()
 submit()
 expect(save).not.toHaveBeenCalled()
 edit('Decrease','1','Expired Items')
 expect(screen.getByText(/next eligible batch expires 2030-12-31/)).toBeVisible()
 expect(document.body.textContent).toContain('3 → 2 pcs')
 expect(button).toBeDisabled()
 fireEvent.click(screen.getByRole('checkbox'))
 submit()
 await waitFor(()=>expect(close).toHaveBeenCalledTimes(1))
 expect(save).toHaveBeenCalledWith('m','a',-1,'Adjustment',expect.any(String),'Expired Items',undefined,'lot1')
})
it('keeps count and key on failed save, retries once with original balance and batch',async()=>{
 const {edit,save,submit,close}=await prepare()
 edit('Count','3','Reconciliation')
 submit()
 expect(save).not.toHaveBeenCalled()
 edit('Count','2','Reconciliation')
 fireEvent.click(screen.getByRole('checkbox'))
 save.mockRejectedValueOnce(Error('offline'))
 submit()
 await screen.findByDisplayValue('2')
 await waitFor(()=>expect(toast).toHaveBeenCalledWith('Not saved: offline','error'))
 expect(close).not.toHaveBeenCalled()
 submit()
 await waitFor(()=>expect(close).toHaveBeenCalledTimes(1))
 expect(save).toHaveBeenCalledTimes(2)
 expect(save.mock.calls[0]).toEqual(['m','a',-1,'Adjustment',expect.any(String),'Reconciliation',3,'lot1'])
 expect(save.mock.calls[1]).toEqual(save.mock.calls[0])
})
it('refuses unavailable lots, then uses only unreserved stock of the reselected location',async()=>{
 const {edit,save,submit,button,change}=await prepare(true)
 edit('Decrease','1','Damaged Goods')
 expect(button).toBeDisabled()
 submit()
 change(screen.getByRole('option',{name:'Second'}).closest('select')!,'b')
 await screen.findByRole('checkbox')
 edit('Decrease','3','Damaged Goods')
 expect(screen.getByText(/Available at this location 2/)).toBeVisible()
 submit()
 expect(save).not.toHaveBeenCalled()
 expect(lots).toHaveBeenLastCalledWith('m','b')
})
