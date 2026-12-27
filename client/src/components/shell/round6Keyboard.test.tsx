import React from 'react'
import {MemoryRouter,useLocation} from 'react-router-dom'
import {render,screen,fireEvent,waitFor} from '@testing-library/react'
import {vi,it,expect} from 'vitest'
import CommandPalette from './CommandPalette'
import CopyInvoice from '../ui/CopyInvoice'
import {setLeaveGuard} from '../../pages/settings/leaveGuard'

function FakeShell(){
 const [open,setOpen]=React.useState(false)
 const loc=useLocation()
 return <>
   <output>{loc.pathname}</output>
   <button onClick={()=>setOpen(true)}>Commands</button>
   <CommandPalette open={open} onClose={()=>setOpen(false)} userId="tester6" commands={
    ['Inventory','Reports','Preferences'].map(label=>({id:label,label,path:'/'+label,group:'Go to'}))
   }/>
 </>
}

it('search, keyboard traversal, cancel leave guard, accept navigation, role-filtered result set',async()=>{
 const guard=vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
 const release=setLeaveGuard(guard)
 try{
  render(<MemoryRouter initialEntries={['/shop']}><FakeShell/></MemoryRouter>)
  const launch=()=>fireEvent.click(screen.getByText('Commands'))
  const input=()=>screen.getByRole('combobox')
  const key=(key:string)=>fireEvent.keyDown(input(),{key})
  launch()
  for(const [k,target] of [['End','Preferences'],['Home','Inventory'],['ArrowDown','Reports'],['ArrowUp','Inventory']]){
    key(k)
    expect(document.getElementById(input().getAttribute('aria-activedescendant')!)).toHaveTextContent(target)
  }
  fireEvent.change(input(),{target:{value:'not here'}})
  key('Enter')
  expect(guard).not.toHaveBeenCalled()
  key('Escape')
  expect(screen.queryByRole('dialog')).toBeNull()
  for(const path of ['/shop','/Reports']){
    launch()
    fireEvent.change(input(),{target:{value:'Reports'}})
    expect(screen.getAllByRole('option')).toHaveLength(1)
    key('Enter')
    await waitFor(()=>expect(screen.getByText(path)).toBeVisible())
  }
  expect(guard).toHaveBeenCalledTimes(2)
 }finally{release()}
})

it('secondary copy failure selects exact text, next selection clears it, click never opens parent',async()=>{
 const writeText=vi.fn().mockRejectedValueOnce(Error('denied')).mockResolvedValueOnce(undefined)
 vi.stubGlobal('navigator',{clipboard:{writeText}})
 const open=vi.fn()
 try{
  const card=(value:string)=><div onClick={open}><CopyInvoice value={value}/></div>
  const view=render(card('INV-A'))
  fireEvent.click(screen.getByRole('button'))
  const field=await screen.findByRole('textbox') as HTMLInputElement
  expect(field.value.slice(field.selectionStart!,field.selectionEnd!)).toBe('INV-A')
  view.rerender(card('INV-B'))
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button'))
  await screen.findByText('Copied')
  expect(writeText.mock.calls).toEqual([['INV-A'],['INV-B']])
  expect(open).not.toHaveBeenCalled()
 }finally{vi.unstubAllGlobals()}
})
