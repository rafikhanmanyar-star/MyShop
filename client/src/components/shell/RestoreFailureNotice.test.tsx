import React from 'react'
import {afterEach,beforeEach,expect,it} from 'vitest'
import {screen,fireEvent,render,cleanup,act} from '@testing-library/react'
import RestoreFailureNotice from './RestoreFailureNotice'
import {reportRestoreFailure,rememberListRestore,listRestorePending,pendingRestoreFailure} from '../../services/fullBackup'
// uat.28 retest R-1: a failed restore stays on screen across the reload made by "Restoring a backup", until it is closed.
beforeEach(()=>sessionStorage.clear())
afterEach(cleanup)

const undone={status:500,code:'RESTORE_UNDONE',error:'The backup was restored, but it could not be updated to this version of MyShop. MyShop put back the data from before the restore (safety backup s.dump), so the shop is as it was.'}

it('shows the failure at once, again after a reload, and forgets it only when the owner closes it',()=>{
  rememberListRestore()
  render(<RestoreFailureNotice/>)
  act(()=>reportRestoreFailure(undone))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/The backup was not restored/)
  expect(screen.getByRole('alertdialog').textContent).toMatch(/safety backup s\.dump/)
  expect(listRestorePending()).toBe(false)
  cleanup() // the page reloads
  render(<RestoreFailureNotice/>)
  expect(screen.getByTestId('restore-failure').textContent).toMatch(/so the shop is as it was/)
  fireEvent.click(screen.getByRole('button',{name:'I have read this'}))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(pendingRestoreFailure()).toBeNull()
  cleanup()
  render(<RestoreFailureNotice/>)
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('names the worst case plainly and keeps refusals before the restore where they were typed',()=>{
  render(<RestoreFailureNotice/>)
  act(()=>reportRestoreFailure({status:401,code:'BAD_PASSWORD',error:'Wrong password'}))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  act(()=>reportRestoreFailure({code:'RESTORE_INCOMPLETE',error:'Do not use the shop until it is fixed. Contact MyShop support.'}))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/do not use the shop/)
})

it('a lost connection during the restore says the result is not known',()=>{
  render(<RestoreFailureNotice/>)
  act(()=>reportRestoreFailure({error:'NetworkError',message:'Cannot reach the API server.',status:0,connectivity:true}))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/may not have finished/)
})

it('review G-1: a Full Backup job that was accepted keeps any failure it reports, even with no status and another code',()=>{
  render(<RestoreFailureNotice/>)
  act(()=>reportRestoreFailure({error:'The backup does not add up.',code:'CONTROL_DIFFERENCE'}))
  expect(screen.queryByRole('alertdialog')).toBeNull() // not known to have started: stays inline
  act(()=>reportRestoreFailure({error:'The backup does not add up.',code:'CONTROL_DIFFERENCE'},{started:true}))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/The restore did not finish/)
  expect(screen.getByRole('alertdialog').textContent).toMatch(/Restore tried on/)
  cleanup() // the reload
  render(<RestoreFailureNotice/>)
  expect(screen.getByRole('alertdialog').textContent).toMatch(/does not add up/)
})

it('review G-4 / G-5: a request never sent, another restore running, or a refusal of the start stay inline',()=>{
  render(<RestoreFailureNotice/>)
  act(()=>reportRestoreFailure({error:'NetworkError',status:0,connectivity:true,notSent:true}))
  act(()=>reportRestoreFailure({status:503,code:'MAINTENANCE',error:'A backup is being restored.'}))
  act(()=>reportRestoreFailure({status:400,code:'SHOP_NAME_MISMATCH',error:'Type the shop name exactly.'}))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  act(()=>reportRestoreFailure({status:500,code:'SAFETY_BACKUP_FAILED',error:'MyShop could not make the safety backup it always makes before a restore, so nothing was restored and the shop is unchanged.'}))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/The backup was not restored/)
})
