import React from 'react'
import {act,fireEvent,render,screen} from '@testing-library/react'
import {expect,it,vi} from 'vitest'
const env=vi.hoisted(()=>({user:{id:'1',role:'admin'},requests:vi.fn()}))
vi.mock('../../context/AuthContext',()=>({useAuth:()=>env}))
vi.mock('../../components/shell/pageTitle',()=>({useSetPageTitle:()=>{}}))
vi.mock('../../services/correctionsApi',()=>({correctionsApi:{requests:env.requests},CORRECTIONS_CHANGED_EVENT:'test-requests'}))
vi.mock('./ApprovalDetail',()=>({default:()=>null}))
vi.mock('./CodDifferences',()=>({default:()=>null}))
vi.mock('./HeldSalesSection',()=>({default:()=>null}))
import Page from './ApprovalsPage'
it('discard in-flight approvals after role change and clear stale history on denial',async()=>{
 let late:any
 const row={id:'1',status:'pending',requestedAt:'2026-12-19',entity:'expense',reason:'Manager only'}
 env.requests.mockResolvedValueOnce([row]).mockImplementationOnce(()=>new Promise(resolve=>{late=resolve}))
 const view=render(<Page/>)
 await screen.findByText(/Manager only/)
 act(()=>{window.dispatchEvent(new Event('test-requests'))})
 env.user.role='cashier'
 env.requests.mockResolvedValueOnce([{...row,status:'rejected',reason:'Own request'}])
 view.rerender(<Page/>)
 await screen.findByText(/Own request/)
 await act(async()=>{late([row])})
 expect(screen.queryByText(/Manager only/)).toBeNull()
 expect(env.requests).toHaveBeenLastCalledWith('mine')
 env.requests.mockRejectedValueOnce(Error('denied'))
 act(()=>{window.dispatchEvent(new Event('test-requests'))})
 await screen.findByRole('alert')
 expect(screen.queryByText(/Own request/)).toBeNull()
 env.requests.mockResolvedValueOnce([])
 fireEvent.click(screen.getByText('Retry'))
 await screen.findByText(/You have not asked/)
})
