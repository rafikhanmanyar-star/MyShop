import React from 'react'
import {it,expect,vi,afterEach} from 'vitest'
import {render,screen,fireEvent,cleanup} from '@testing-library/react'
import Tab from './IncompleteProductsTab'
const state=vi.hoisted(()=>({calls:[] as string[],fail:true}))
vi.mock('../../../context/InventoryContext',()=>({useInventory:()=>({items:['Milk','Tea'].map(name=>({id:name,sku:name,name,costPrice:10,retailPrice:20,unit:'pack',barcode:'',warehouseStock:{}}))})}))
vi.mock('../../categories/CategoryPicker',()=>({default:()=>null}))
vi.mock('../../categories/useCategoryTree',()=>({useCategoryTree:()=>({tree:[]})}))
vi.mock('../../categories/categoryTree',()=>({categoryLabel:()=>'',matchesCategory:()=>true}))
vi.mock('../pos/AddOrEditSkuModal',()=>({default:({isOpen,onClose,onItemReady,initialEditingItem:item}:any)=>isOpen?<div>
 <button onClick={onClose}>Cancel edit</button>
 <button onClick={()=>{if(item.id==='Tea'&&state.fail){state.fail=false;return}
 state.calls.push(item.id);onClose();onItemReady(item,'updated')}}>Save {item.name}</button></div>:null}))
afterEach(cleanup)
it('R8 incomplete selection reuses the SKU form and retains failed or cancelled items only',()=>{
 render(<Tab/>)
 for(const name of ['Milk','Tea'])fireEvent.click(screen.getByLabelText('Select '+name))
 const click=(name:string)=>fireEvent.click(screen.getByRole('button',{name}))
 click('Fix selected (2)')
 click('Cancel edit')
 expect(state.calls).toEqual([])
 click('Fix selected (2)')
 click('Save Milk')
 expect(state.calls).toEqual(['Milk'])
 click('Save Tea')
 expect(state.calls).toEqual(['Milk'])
 click('Cancel edit')
 click('Fix selected (1)')
 click('Save Tea')
 expect(state.calls).toEqual(['Milk','Tea'])
 expect(screen.queryByText(/Fix selected/)).toBeNull()
})
