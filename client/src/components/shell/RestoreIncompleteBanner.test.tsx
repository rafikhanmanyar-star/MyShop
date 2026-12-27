import React from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {screen,render,cleanup,waitFor} from '@testing-library/react'
vi.mock('../../config/edition',()=>({IS_STANDALONE:true}))
vi.mock('../../config/apiUrl',()=>({getApiBaseUrl:()=>'/api'}))
import RestoreIncompleteBanner from './RestoreIncompleteBanner'
// uat.29 R-1: the critical warning after an incomplete restore comes from the server, so it is back after every reload and cannot be closed.
afterEach(()=>{cleanup();vi.unstubAllGlobals()})
const health=(body:any)=>vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>body})))

it('shows the critical warning with the safety backup, with nothing to close it',async()=>{
  health({status:'healthy',restoreIncomplete:{safetyBackup:'myshop_x_20261226-071500_1.2.16_pre-restore.dump',since:'2026-12-26T02:15:00Z'}})
  render(<RestoreIncompleteBanner/>)
  const alert=await screen.findByTestId('restore-incomplete')
  expect(alert.textContent).toMatch(/The last restore did not finish\. Do not use the shop\./)
  expect(alert.textContent).toMatch(/will not accept sales or other changes/)
  expect(alert.textContent).toContain('myshop_x_20261226-071500_1.2.16_pre-restore.dump')
  expect(screen.queryByRole('button')).toBeNull()
  cleanup() // the page reloads: the server still says so
  render(<RestoreIncompleteBanner/>)
  expect(await screen.findByTestId('restore-incomplete')).toBeTruthy()
})

it('review H-3: shows the warning when health answers 503 because the database check failed',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>({ok:false,status:503,json:async()=>({status:'unhealthy',database:'error',restoreIncomplete:{safetyBackup:'s.dump',since:''}})})))
  render(<RestoreIncompleteBanner/>)
  expect((await screen.findByTestId('restore-incomplete')).textContent).toContain('s.dump')
})

it('shows nothing once the shop is recovered',async()=>{
  const f=vi.fn(async()=>({ok:true,json:async()=>({status:'healthy'})}))
  vi.stubGlobal('fetch',f)
  render(<RestoreIncompleteBanner/>)
  await waitFor(()=>expect(f).toHaveBeenCalled())
  expect(screen.queryByTestId('restore-incomplete')).toBeNull()
})
