import React from 'react'
import {render,screen,fireEvent} from '@testing-library/react'
import {it,vi,expect} from 'vitest'
const summary=vi.hoisted(()=>vi.fn())
vi.mock('../../../services/shopApi',()=>({
  expensesApi:{reports:{summary,categoryWise:async()=>[],monthlyTrend:async()=>[]},getCategories:async()=>[],list:async()=>[]},
  accountingApi:{getAccounts:async()=>[]}
}))
import Reports from './ExpenseReportsTab'
it('reports do not show stale totals on reversed range or failed read',async()=>{
 vi.stubGlobal('ResizeObserver',class{observe(){}unobserve(){}disconnect(){}})
 summary.mockResolvedValueOnce({total:2065})
 render(<Reports/>)
 await screen.findByText(/2,065/)
 fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2099-12-31'}})
 await screen.findByText(/Start date must/)
 expect(screen.queryByText(/2,065/)).toBeNull()
 expect(summary).toHaveBeenCalledTimes(1)
 summary.mockRejectedValueOnce(Error('offline'))
 fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2020-12-31'}})
 await screen.findByText(/reports unavailable/)
 expect(screen.queryByText(/Total expense/)).toBeNull()
 summary.mockResolvedValueOnce({total:1065})
 fireEvent.click(screen.getByText('Retry'))
 await screen.findByText(/1,065/)
 vi.unstubAllGlobals()
})
