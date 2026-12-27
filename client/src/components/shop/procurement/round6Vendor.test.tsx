import React from 'react'
import {render,screen,fireEvent,within,waitFor} from '@testing-library/react'
import {it,vi,expect} from 'vitest'
const api=vi.hoisted(()=>({getVendors:vi.fn(),deleteVendor:vi.fn(),updateVendor:vi.fn()}))
vi.mock('../../../services/shopApi',()=>({shopApi:api}))
vi.mock('../../../context/AppContext',()=>({useAppContext:()=>({dispatch:vi.fn()})}))
import Directory from './VendorDirectorySection'

it('filtered similar names target one ID through edit, denied edit, cancel, deactivate and reactivate',async()=>{
 const vendors=[{id:'a',name:'Vendor A',is_active:true},{id:'b',name:'Vendor A2',is_active:true}]
 api.getVendors.mockImplementation(async()=>structuredClone(vendors))
 api.updateVendor.mockRejectedValueOnce(Error('denied')).mockImplementation(async(id,body)=>{
   expect(id).toBe('b')
   Object.assign(vendors[1],body)
 })
 api.deleteVendor.mockImplementation(async id=>{expect(id).toBe('b');vendors[1].is_active=false})
 const warn=vi.spyOn(window,'alert').mockImplementation(()=>{})
 const confirm=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
 try{
   render(<Directory/>)
   const search=screen.getByPlaceholderText(/Search by name/)
   fireEvent.change(search,{target:{value:'Vendor A'}})
   const row=async(text:string)=>within((await screen.findByText(text)).closest('tr')!)
   fireEvent.click((await row('Vendor A2')).getByTitle('Edit'))
   const name=await screen.findByPlaceholderText('Contact or business name')
   fireEvent.change(name,{target:{value:'Vendor A2 revised'}})
   fireEvent.click(screen.getByText('Update'))
   await waitFor(()=>expect(warn).toHaveBeenCalled())
   expect(name).toHaveValue('Vendor A2 revised')
   fireEvent.click(screen.getByText('Update'))
   const r=await row('Vendor A2 revised')
   fireEvent.click(r.getByTitle('Deactivate'))
   expect(api.deleteVendor).not.toHaveBeenCalled()
   fireEvent.click(r.getByTitle('Deactivate'))
   fireEvent.click(await screen.findByTitle('Activate'))
   await waitFor(()=>expect(screen.getAllByTitle('Deactivate')).toHaveLength(2))
   expect(search).toHaveValue('Vendor A')
   expect(vendors[0]).toEqual({id:'a',name:'Vendor A',is_active:true})
   expect(vendors[1].is_active).toBe(true)
 }finally{warn.mockRestore();confirm.mockRestore()}
})
