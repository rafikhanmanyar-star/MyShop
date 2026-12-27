/**
 * Expenses dates in a UTC+5 and a UTC−5 shop (tracker WP-16 item; UAT F03). expense_date is a calendar date; the API
 * sends it as the server's local midnight in UTC ISO ("2026-09-26T19:00:00.000Z" in Karachi, "…T05:00:00.000Z" in
 * Bogotá). The list and the CSV export show the shop's calendar date, and the date filters go to the API exactly as
 * typed (no UTC shift). Stored data is not touched.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ list: vi.fn(), rows: [] as any[] }));
vi.mock('../../../services/shopApi', () => ({
  expensesApi: { list: api.list, getCategories: async () => [] },
  accountingApi: { getAccounts: async () => [] },
}));
vi.mock('../../../services/expenseSyncService', () => ({ getAllPending: async () => [], processQueue: async () => ({ succeeded: 0 }) }));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'admin', tenantId: 't1' } }) }));
vi.mock('./ExpenseFormModal', () => ({ default: () => null }));
vi.mock('../../corrections/CorrectionDialog', () => ({ default: () => null }));

const { default: ExpensesTab } = await import('./ExpensesTab');
const TZ0 = process.env.TZ;

const shopIn = (tz: string, isoForThe27th: string) => {
  process.env.TZ = tz; // Node applies a changed TZ to Date at once
  expect(new Date(isoForThe27th).getTimezoneOffset()).toBe(tz === 'Asia/Karachi' ? -300 : 300);
  expect(new Date(isoForThe27th).getHours()).toBe(0); // the API's value is local midnight in this shop
  api.rows = [{ id: 'e1', expenseDate: isoForThe27th, categoryName: 'Utilities', expenseAccountName: '61003 — Electricity', amount: 1800, paymentMethod: 'CASH', description: 'Electricity' }];
  api.list.mockReset();
  api.list.mockImplementation(async () => ({ rows: api.rows, total: api.rows.length }));
  return render(<MemoryRouter><ExpensesTab refreshKey={0} /></MemoryRouter>);
};


afterEach(()=>{process.env.TZ=TZ0;vi.restoreAllMocks();vi.useRealTimers()})
it('C12-1 Dec 1–31 versus Nov 19–Dec 20 retained after failure and retry, Dec 19/20 CSV',async()=>{
 vi.useFakeTimers({toFake:['Date']})
 vi.setSystemTime(new Date('2026-12-20T00:01:00+05:00'))
 const {container}=shopIn('Asia/Karachi','2026-09-26T19:00:00.000Z')
 await screen.findByText('2026-09-27')
 expect(api.list.mock.calls[0][0]).toMatchObject({fromDate:'2026-12-01',toDate:'2026-12-31'})
 api.rows=['2026-12-18T19:00:00.000Z','2026-12-19T19:00:00.000Z'].map((expenseDate,i)=>({...api.rows[0],id:'e'+i,expenseDate}))
 fireEvent.click(screen.getByRole('button',{name:'Pick range'}))
 const [from,to]=Array.from(container.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
 fireEvent.change(from,{target:{value:'2026-11-19'}})
 api.list.mockRejectedValueOnce(Error('offline'))
 fireEvent.change(to,{target:{value:'2026-12-20'}})
 await screen.findByText(/Expenses unavailable/)
 expect(screen.getByRole('button',{name:/Export CSV/i})).toBeDisabled()
 fireEvent.click(screen.getByRole('button',{name:'Retry'}))
 await screen.findByText('2026-12-19')
 expect(screen.getByText('2026-12-20')).toBeVisible()
 expect(api.list.mock.lastCall![0]).toMatchObject({fromDate:'2026-11-19',toDate:'2026-12-20'})
 let blob:Blob|undefined
 ;(URL as any).createObjectURL=(b:Blob)=>{blob=b;return 'blob:lab'}
 ;(URL as any).revokeObjectURL=()=>{}
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{})
 fireEvent.click(screen.getByRole('button',{name:/Export CSV/i}))
 const csv=await blob!.text()
 expect(csv).toMatch(/"2026-12-19"/)
 expect(csv).toMatch(/"2026-12-20"/)
 expect(csv.trim().split('\n')).toHaveLength(3)
})
