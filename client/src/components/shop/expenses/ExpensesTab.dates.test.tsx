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

describe.each([
  ['Asia/Karachi', 'UTC+5', '2026-09-26T19:00:00.000Z'],
  ['America/Bogota', 'UTC−5', '2026-09-27T05:00:00.000Z'],
])('Expenses dates in %s (%s)', (tz, _label, iso) => {
  afterEach(() => { process.env.TZ = TZ0; vi.restoreAllMocks(); });

  it('the list shows 2026-09-27', async () => {
    shopIn(tz, iso);
    expect(await screen.findByText('2026-09-27')).toBeInTheDocument();
    expect(screen.queryByText(iso)).toBeNull();
  });

  it('the date filters reach the API exactly as typed', async () => {
    const { container } = shopIn(tz, iso);
    await screen.findByText('2026-09-27');
    fireEvent.click(screen.getByRole('button', { name: 'Pick range' }));
    const [from, to] = Array.from(container.querySelectorAll('input[type="date"]')) as HTMLInputElement[];
    fireEvent.change(from, { target: { value: '2026-09-27' } });
    fireEvent.change(to, { target: { value: '2026-09-27' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ fromDate: '2026-09-27', toDate: '2026-09-27' })));
  });

  it('rejects reversed dates, resets every filter and distinguishes failed reads from empty results',async()=>{
    shopIn(tz,iso);
    await screen.findByText('2026-09-27');
    fireEvent.change(screen.getByLabelText('Search expenses'),{target:{value:'Electric'}});
    fireEvent.change(screen.getByLabelText('Payment method'),{target:{value:'CASH'}});
    fireEvent.click(screen.getByRole('button',{name:'Pick range'}));
    fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2099-12-31'}});
    expect(await screen.findByText(/Start date must/)).toBeInTheDocument();
    expect(screen.getByRole('button',{name:/Export CSV/})).toBeDisabled();
    api.list.mockRejectedValueOnce(Error('offline'));
    fireEvent.click(screen.getByRole('button',{name:'Reset filters'}));
    await screen.findByText(/Expenses unavailable/);
    expect(screen.queryByText('2026-09-27')).toBeNull();
    expect(screen.getByLabelText('Search expenses')).toHaveValue('');
    expect(screen.getByLabelText('Payment method')).toHaveValue('');
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));
    await screen.findByText('2026-09-27');
  });

  it('the CSV export has the calendar date', async () => {
    shopIn(tz, iso);
    await screen.findByText('2026-09-27');
    let blob: Blob | undefined;
    (URL as any).createObjectURL = vi.fn((b: Blob) => { blob = b; return 'blob:x'; });
    (URL as any).revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/i }));
    expect(click).toHaveBeenCalled();
    const text = await blob!.text();
    expect(text.split('\n')[1]).toMatch(/^"2026-09-27","Utilities"/);
    expect(text).not.toContain(iso);
  });
});
describe('R8 register',()=>{
 for(const n of [0,1,501,5001]) it('reads and orders '+n+' recorded rows',async()=>{
  const rows=Array.from({length:n},(_,i)=>({id:String(i),description:'Receipt-'+i,amount:i+1,expenseDate:'2026-12-01'}))
  api.list.mockReset().mockImplementation(async({limit,offset})=>({rows:rows.slice(offset,offset+limit),total:n}))
  const view=render(<MemoryRouter><ExpensesTab refreshKey={0}/></MemoryRouter>)
  await screen.findByText(n+' expense(s)')
  await waitFor(()=>expect(api.list).toHaveBeenCalledTimes(Math.max(1,Math.ceil(n/500))))
  expect(view.container.querySelectorAll('tbody tr').length).toBeLessThanOrEqual(100)
  const sort=screen.getByRole('button',{name:'Amount'})
  fireEvent.click(sort);fireEvent.click(sort)
  if(n)expect(view.container.querySelector('tbody tr')?.textContent).toContain('Receipt-'+(n-1))
  expect(screen.getByRole('button',{name:'Print expenses'})).toHaveProperty('disabled',!n)
 })
 for(const fault of ['truncated','duplicate','changed'])it('refuses '+fault+' and recovers',async()=>{
  const rows=Array.from({length:501},(_,i)=>({id:String(i),description:'Receipt-'+i,amount:1,expenseDate:'2026-12-01'}))
  let broken=true
  api.list.mockReset().mockImplementation(async({limit,offset})=>offset&&broken?
    {rows:fault==='truncated'?[]:[rows[fault==='duplicate'?0:500]],total:fault==='changed'?502:501}:
    {rows:rows.slice(offset,offset+limit),total:501})
  render(<MemoryRouter><ExpensesTab refreshKey={0}/></MemoryRouter>)
  await screen.findByText(/Expenses unavailable/)
  expect(screen.getByRole('button',{name:/Export CSV/})).toBeDisabled()
  broken=false;fireEvent.click(screen.getByText('Retry'));await screen.findByText('501 expense(s)')
 })
})
