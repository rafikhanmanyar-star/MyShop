import React from 'react';
import { describe, beforeEach, it, vi, expect } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import ShiftsAdminPage from './ShiftsAdminPage';

const fixture = vi.hoisted(() => ({
  simple: true, role: 'admin', isDay: false, closed: false, close: vi.fn(),
}));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: { role: fixture.role }, tenant: {} }) }));
vi.mock('../../../config/edition', () => ({ EDITION:'simple',hasFeature: (f: string) => f === 'daySummary' && fixture.simple }));
vi.mock('./shiftZSlip', () => ({ printShiftZ: async () => ({ ok: true }) }));
vi.mock('../../../services/shopApi', () => ({ shiftsApi: {
  list: async () => [{ id: 's', is_day: fixture.isDay, cashier_name: 'Test Owner',
    status: fixture.closed ? 'closed' : 'open', opening_cash: '0.00', opening_time: '2026-12-18T04:54:35Z' }],
  getStats: async () => ({ expectedCash: 430, cashCollected: 430, totalRefundAmount: 0, pettyCashUsed: 0 }),
  getHandoverRecipients: async () => [], getAdminSummary: async () => null, close: fixture.close,
} }));
describe('Simple legacy drawer', () => {
  beforeEach(() => {
    Object.assign(fixture, { simple: true, role: 'admin', isDay: false, closed: false });
    fixture.close.mockReset().mockImplementation(async () => { fixture.closed = true; });
  });
  it.each([{role:'accountant'}, {simple:false}, {isDay:true}, {closed:true}])('does not expose closure for %o', async (patch) => {
    Object.assign(fixture, patch);
    render(<ShiftsAdminPage />);
    await screen.findByText('Test Owner');
    expect(screen.queryByRole('button', { name: 'Close shift' })).toBeNull();
  });
  it('uses the existing count dialog, requires a variance explanation and refreshes the list', async () => {
    render(<ShiftsAdminPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shift' }));
    await screen.findByText('Expected Cash in Drawer');
    expect(screen.getAllByText('430.00').length).toBeGreaterThan(0);
    const count = screen.getByRole('spinbutton');
    const submit = screen.getByRole('button', { name: /close shift & hand over/i });
    fireEvent.change(count, { target: { value: '420' } });
    fireEvent.submit(submit.closest('form')!);
    expect(fixture.close).not.toHaveBeenCalled();
    fireEvent.change(count, { target: { value: '430' } });
    fireEvent.click(submit);
    await screen.findByText('Shift closed');
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(fixture.close).toHaveBeenCalledWith('s', expect.objectContaining({ closingCashActual: 430 }));
    await waitFor(() => expect((screen.getByText('Done') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Done'));
    await screen.findByText('Reopen');
    expect(screen.queryByRole('button', { name: 'Close shift' })).toBeNull();
  });
});
