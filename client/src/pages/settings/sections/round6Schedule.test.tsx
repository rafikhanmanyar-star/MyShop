import React from 'react'
import {render,screen,fireEvent,waitFor} from '@testing-library/react'
import {it,vi,expect} from 'vitest'
import {MemoryRouter} from 'react-router-dom'
const mock=vi.hoisted(()=>({
 backups:{status:vi.fn(),list:vi.fn(async()=>[]),saveSettings:vi.fn(),restore:vi.fn()},
 importKind:vi.fn(),toast:{success:vi.fn(),error:vi.fn()}
}))
vi.mock('../../../components/ui/Toast',()=>({useToast:()=>mock.toast}))
vi.mock('../../../services/shopApi',()=>({dataApi:{backups:mock.backups}}))
vi.mock('./fullBackup/FullBackupPanel',()=>({default:()=>null}))
vi.mock('./PortableTransfer',()=>({PortableExport:()=>null,PortableImport:()=>null}))
vi.mock('./MigrationTransfer',()=>({MigrationExport:()=>null,MigrationImport:()=>null}))
vi.mock('./dataTransfer',()=>({importKind:mock.importKind,exportKind:vi.fn()}))
import DataSection from './DataSection'
import BackupSection from './BackupSection'

for(const edition of ['simple','network'] as const){
 const props=(role:string)=>({role,label:'Test',edition,canEdit:role==='admin',userName:'reviewer'})
 it(edition+' shows schedule and catch-up, retains setting after failure, retries, blocks accountant',async()=>{
   const status={state:'none',settings:{dailyTime:'23:30',secondFolder:null},folder:'synthetic'}
   mock.backups.status.mockResolvedValue(status)
   mock.backups.saveSettings.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({})
   const panel=(role:string)=><MemoryRouter><BackupSection {...props(role)}/></MemoryRouter>
   const view=render(panel('admin'))
   await screen.findByText(/within 5 minutes/)
   const input=screen.getByLabelText(/Daily backup time/)
   expect(input).toHaveValue('23:30')
   fireEvent.change(input,{target:{value:'22:10'}})
   fireEvent.click(screen.getByRole('button',{name:'Save'}))
   await waitFor(()=>expect(mock.toast.error).toHaveBeenCalledWith('offline'))
   expect(input).toHaveValue('22:10')
   mock.backups.status.mockResolvedValue({...status,settings:{dailyTime:'22:10'}})
   fireEvent.click(screen.getByRole('button',{name:'Save'}))
   await screen.findByText('22:10')
   expect(mock.backups.saveSettings).toHaveBeenLastCalledWith({dailyTime:'22:10',secondFolder:null})
   view.rerender(panel('accountant'))
   expect(input).toBeDisabled()
   expect(screen.queryByRole('button',{name:'Save'})).toBeNull()
   expect(mock.backups.restore).not.toHaveBeenCalled()
   vi.clearAllMocks()
 })
 it(edition+' owner gets failed import row and can choose the same file again',async()=>{
   mock.importKind.mockResolvedValueOnce({ok:false,errors:[{row:12,field:'sku',message:'Duplicate SKU'}]})
     .mockResolvedValueOnce({ok:false,errors:[{row:0,message:'No rows'}]})
   const view=render(<MemoryRouter><DataSection {...props('admin')}/></MemoryRouter>)
   const input=view.container.querySelector('input[type=file]')!
   const file=new File(['synthetic'],'test.xlsx')
   const send=()=>fireEvent.change(input,{target:{files:[file]}})
   send()
   await screen.findByText(/Row 12.*Duplicate SKU/)
   send()
   await screen.findByText(/File.*No rows/)
   expect(screen.queryByText(/Duplicate SKU/)).toBeNull()
   expect(mock.importKind).toHaveBeenCalledTimes(2)
   expect(mock.toast.success).not.toHaveBeenCalled()
   vi.clearAllMocks()
 })
}

import AboutSection from './AboutSection'

for(const edition of ['simple','network','cloud'] as const){
 it(edition+' health needs an explicit database signal and recovers without an update',async()=>{
   const fetch=vi.fn()
   vi.stubGlobal('fetch',fetch)
   try{
     for(const [value,expected] of [[null,'not reachable'],[{},'not reachable'],[{database:'disconnected'},'not reachable'],[{database:'connected'},'healthy']] as const){
       fetch.mockResolvedValueOnce({ok:true,json:async()=>value})
       const view=render(<MemoryRouter><AboutSection {...{edition,role:'admin',canEdit:true,label:'About',userName:'owner'} as any}/></MemoryRouter>)
       expect(await screen.findByText(expected)).toBeVisible()
       expect(screen.getByText(edition==='cloud'?/cloud channel/:/manual updates/)).toBeVisible()
       view.unmount()
     }
     expect(fetch.mock.calls.every(([url])=>url.endsWith('/health'))).toBe(true)
   }finally{vi.unstubAllGlobals()}
 })
}
