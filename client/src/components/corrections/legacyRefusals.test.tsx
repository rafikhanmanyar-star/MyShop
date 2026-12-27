import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ legacyRefusals: vi.fn(), ackLegacyRefusals: vi.fn() }));
vi.mock('../../services/correctionsApi', async (orig) => ({ ...(await orig<object>()), correctionsApi: api }));
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', userId: 'u1', username: 'karim', name: 'Karim', role: 'admin', tenantId: 't' } }),
}));

import LegacyRefusalsNotice, { describeRecord } from './LegacyRefusalsNotice';

const REFUSALS = [
  { id: 'a1', at: '2026-09-26T05:14:00.000Z', action: 'Delete', entity: 'expense', entityId: 'e1', record: 'Expense · Rent · 1200.00 · 2026-09-25', kind: 'Expense', label: 'Rent', amount: 1200, date: '2026-09-25', stillRecorded: true, status: null },
  { id: 'a2', at: '2026-09-26T05:14:01.000Z', action: 'Delete', entity: 'expense', entityId: 'e2', record: 'Expense · Tea · 300.00 · 2026-09-25', kind: 'Expense', label: 'Tea', amount: 300, date: '2026-09-25', stillRecorded: true, status: null },
];

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

const renderAt = () =>
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <LegacyRefusalsNotice />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );

describe('changes not saved from an out-of-date screen', () => {
  beforeEach(() => {
    api.legacyRefusals.mockReset();
    api.ackLegacyRefusals.mockReset().mockResolvedValue({ acknowledged: 2 });
  });

  it('lists each refused change, says the records are unchanged, and OK acknowledges them', async () => {
    api.legacyRefusals.mockResolvedValue({ refusals: REFUSALS });
    renderAt();
    const dialog = await screen.findByRole('dialog', { name: 'Changes not saved from an out-of-date screen' });
    expect(dialog).toHaveTextContent('tried to change 2 posted records');
    expect(dialog).toHaveTextContent('these changes were not saved');
    expect(dialog).toHaveTextContent('The records are unchanged and still count in your books.');
    expect(screen.getByText('Delete not saved · Expense · Rent · Rs 1,200 · 25 Sep')).toBeInTheDocument();
    expect(screen.getAllByText(/still recorded, unchanged/)).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(api.ackLegacyRefusals).toHaveBeenCalledWith(['a1', 'a2']);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('Correct… opens the record with its Correct dialog and acknowledges the list', async () => {
    api.legacyRefusals.mockResolvedValue({ refusals: REFUSALS.slice(0, 1) });
    renderAt();
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog')).toHaveTextContent('The record is unchanged and still counts in your books.');
    await userEvent.click(screen.getByRole('button', { name: 'Correct…' }));
    expect(api.ackLegacyRefusals).toHaveBeenCalledWith(['a1']);
    expect(screen.getByTestId('where')).toHaveTextContent('/expenses?correct=expense:e1');
  });

  it('formats each record like the rest of the app, keeping the amount on one line', () => {
    expect(describeRecord(REFUSALS[0] as any)).toBe('Expense · Rent · Rs 1,200 · 25 Sep');
  });

  it('shows nothing when no change was refused', async () => {
    api.legacyRefusals.mockResolvedValue({ refusals: [] });
    renderAt();
    await waitFor(() => expect(api.legacyRefusals).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('the current app identifies itself', () => {
  it('every API call carries X-MyShop-Client, so the server knows it shows refusals itself', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { apiClient } = await vi.importActual<typeof import('../../services/apiClient')>('../../services/apiClient');
    await apiClient.get('/shop/anything');
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['X-MyShop-Client']).toBe('app/0.0.0-test');
    vi.unstubAllGlobals();
  });
});
