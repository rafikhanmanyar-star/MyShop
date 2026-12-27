import React from 'react'
import {it,expect,vi,afterEach} from 'vitest'
import {render,screen,fireEvent,cleanup,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {skuDraftKey,saveSkuDraft,loadSkuDraft,defaultSkuFormValues} from '../pos/sku-modal/utils'
import SkuPages from './SkuPages'

const {update}=vi.hoisted(()=>({update:vi.fn()}))
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({tenant:{id:'a'},user:{id:'owner'}})}))
vi.mock('../../../context/InventoryContext',()=>({useInventory:()=>({items:[],updateItem:update})}))
vi.mock('../../../services/categoriesOfflineCache',()=>({getShopCategoriesOfflineFirst:async()=>[]}))
vi.mock('../../../services/shopApi',()=>({shopApi:{getShopBrands:async()=>[]}}))
vi.mock('../../categories/CategoryPicker',()=>({default:()=>null}))
afterEach(()=>{cleanup();localStorage.clear();vi.restoreAllMocks()})
it('isolates drafts by shop, identity and SKU and reports unavailable storage',()=>{
 const key=skuDraftKey('a','owner','1')
 const values={...defaultSkuFormValues,name:'One',sku:'1',imageUrl:'private',pin:'excluded'}
 expect(saveSkuDraft(key,values)).toBe(true)
 expect(loadSkuDraft(key)).toMatchObject({name:'One'})
 expect(localStorage.getItem(key!)).not.toMatch(/private|excluded/)
 for(const k of [skuDraftKey('b','owner','1'),skuDraftKey('a','other','1'),skuDraftKey('a','owner','2'),null])expect(loadSkuDraft(k)).toBeNull()
 vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('quota')})
 expect(saveSkuDraft(key,values)).toBe(false)
})
it('preserves two edits, guards inactive close, restores a draft and never auto-posts',async()=>{
 const show=(id:string)=><MemoryRouter><SkuPages request={{id,name:id,sku:id+'-1',retailPrice:90,costPrice:45,unit:'pcs',category:'Test'} as any} consume={()=>{}} saved={()=>{}}/></MemoryRouter>
 const {rerender,unmount}=render(show('Milk'))
 const edit=async(before:string,after:string)=>{
    const input=await screen.findByDisplayValue(before)
    fireEvent.change(input,{target:{value:after}})
 }
 await edit('Milk','Milk edited')
 fireEvent.click(screen.getByRole('button',{name:'Stock'}))
 rerender(show('Tea'))
 await edit('Tea','Tea edited')
 fireEvent.click(screen.getByRole('button',{name:'Close Milk'}))
 expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
 fireEvent.click(screen.getByText('Continue editing'))
 expect(screen.getByDisplayValue('Milk edited')).toBeInTheDocument()
 fireEvent.keyDown(window,{key:'Escape'})
 fireEvent.click(screen.getByRole('alertdialog').querySelector('button')!)
 await waitFor(()=>expect(screen.queryByRole('button',{name:'Close Milk'})).toBeNull())
 fireEvent.click(screen.getByRole('button',{name:/Tea-1 · Tea/}))
 expect(screen.getByDisplayValue('Tea edited')).toBeInTheDocument()
 fireEvent.keyDown(window,{key:'Escape'})
 expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'Continue editing'}))
 const event=new Event('beforeunload',{cancelable:true})
 window.dispatchEvent(event)
 expect(event.defaultPrevented).toBe(true)
 unmount()
 render(show('Milk'))
 expect(await screen.findByDisplayValue('Milk edited')).toBeInTheDocument()
 expect(update).not.toHaveBeenCalled()
},15000)
it('marks dirty, retains failed draft, then discards on explicit request',async()=>{
 render(<MemoryRouter><SkuPages request={{id:'m',name:'Milk',sku:'M1',retailPrice:90,costPrice:45,unit:'pcs',category:'Test'} as any} consume={()=>{}} saved={()=>{}}/></MemoryRouter>)
 const field=await screen.findByDisplayValue('Milk')
 vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('quota')})
 fireEvent.change(field,{target:{value:'New name'}})
 expect(await screen.findByRole('button',{name:/\* M1 · Milk/})).toBeVisible()
 fireEvent.keyDown(window,{key:'Escape'})
 fireEvent.click((await screen.findByRole('alertdialog')).querySelector('button')!)
 expect(await screen.findByText(/Draft unavailable/)).toBeVisible()
 expect(screen.getByDisplayValue('New name')).toBeVisible()
 expect(screen.getByRole('alertdialog')).toBeVisible()
 fireEvent.click(screen.getByRole('button',{name:'Discard'}))
 await waitFor(()=>expect(screen.queryByRole('button',{name:'Close Milk'})).toBeNull())
 expect(loadSkuDraft(skuDraftKey('a','owner','m'))).toBeNull()
 expect(update).not.toHaveBeenCalled()
},15000)
