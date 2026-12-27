/**
 * UAT F12: a correction that moves counter cash asks where the cash goes (a drawer or the safe); nothing is picked
 * for the user. The server blocks with CASH_SOURCE_REQUIRED; the dialog shows the open drawers and the safe, and the
 * preview and the submit carry the choice.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ preview: vi.fn(), submit: vi.fn(), audit: vi.fn() }));
vi.mock('../../services/correctionsApi', async (orig) => ({ ...(await orig<object>()), correctionsApi: api }));
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', userId: 'u1', username: 'owner', name: 'Owner', role: 'admin', tenantId: 't' } }),
}));
vi.mock('../../services/shopApi', async (orig) => ({
  ...(await orig<object>()),
  shiftsApi: { list: async () => [{ id: 'sh-1', status: 'open', cashier_id: 'c1', cashier_name: 'Cashier1', terminal_name: 'Main Terminal', opening_time: '2026-09-27T11:02:00Z' }] },
}));

import CorrectionDialog from './CorrectionDialog';

const preview = (blocking: any[], label = 'Cash PKR 120 through the drawer of Cashier1 (opened 27 Sep 16:02)') => ({
  preview: {
    entity: 'sale', entityId: 's1', action: 'reverse', postingDate: '2026-09-27',
    title: { kindLabel: 'Sale', ref: 'SALE-1', date: '2026-09-27', amount: 120, status: 'posted' },
    effects: blocking.length ? [] : [{ group: 'links', label }], warnings: [], journalLines: [], numbers: { reversal: 'RV-9' },
  },
  previewHash: blocking.length ? 'h0' : 'h1', blocking, approvalRequired: false, pendingRequestId: null,
});

describe('Corrections dialog: cash source (UAT F12)', () => {
  beforeEach(() => {
    api.preview.mockReset();
    api.submit.mockReset();
    api.audit.mockResolvedValue({ events: [], pending: null });
  });

  it('asks for the drawer when the server needs it, previews and posts with the chosen drawer', async () => {
    api.preview.mockImplementation(async (_e: string, _i: string, _a: string, _ed: unknown, cashSource?: any) =>
      cashSource?.shiftId === 'sh-1' ? preview([]) : preview([{ code: 'CASH_SOURCE_REQUIRED', text: 'This correction moves PKR 120 in cash. Choose the open shift whose drawer it goes through, or the safe with a note.' }]));
    api.submit.mockResolvedValue({ status: 'applied', reversal: { id: 'm1', number: 'RV-9' } });
    render(<MemoryRouter><CorrectionDialog open entity="sale" id="s1" initialAction="reverse" onClose={() => undefined} /></MemoryRouter>);
    expect(await screen.findByText(/moves PKR 120 in cash/)).toBeInTheDocument();
    const select = await screen.findByLabelText(/Cash goes through/);
    expect(screen.getByRole('option', { name: /Safe \(owner, with a note/ })).toBeInTheDocument();
    await screen.findByRole('option', { name: /Drawer of Cashier1 · Main Terminal/ }); // the open drawers load from the server
    await userEvent.selectOptions(select, 'sh-1');
    await waitFor(() => expect(api.preview).toHaveBeenLastCalledWith('sale', 's1', 'reverse', undefined, { shiftId: 'sh-1' }));
    expect(await screen.findByText(/through the drawer of Cashier1/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Customer changed mind');
    await userEvent.click(screen.getByRole('button', { name: /Reverse/ }));
    await waitFor(() => expect(api.submit).toHaveBeenCalledWith(expect.objectContaining({ cashSource: { shiftId: 'sh-1' }, previewHash: 'h1' })));
  });

  it('the safe needs a note and is sent as the safe, not as a drawer', async () => {
    api.preview.mockImplementation(async (_e: string, _i: string, _a: string, _ed: unknown, cashSource?: any) =>
      cashSource?.safe && String(cashSource.note ?? '').length >= 5 ? preview([], 'Cash PKR 120 to or from the safe: paid from the safe')
        : cashSource?.safe ? preview([{ code: 'SAFE_NOTE_REQUIRED', text: 'Say why this cash goes to or from the safe (note).' }])
          : preview([{ code: 'CASH_SOURCE_REQUIRED', text: 'This correction moves PKR 120 in cash.' }]));
    render(<MemoryRouter><CorrectionDialog open entity="sale" id="s1" initialAction="reverse" onClose={() => undefined} /></MemoryRouter>);
    await userEvent.selectOptions(await screen.findByLabelText(/Cash goes through/), 'safe');
    expect(await screen.findByText(/Say why this cash goes to or from the safe/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Why the safe/), 'paid from the safe');
    expect(await screen.findByText(/to or from the safe: paid from the safe/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(api.preview).toHaveBeenLastCalledWith('sale', 's1', 'reverse', undefined, { safe: true, note: 'paid from the safe' });
  });
});
