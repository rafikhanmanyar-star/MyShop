/**
 * UAT F17: while the till is offline, the periodic shift refresh fails. The shift already loaded must be kept, or the
 * next offline sale is queued with no shift (the owner then cannot tell which drawer count its cash was in). A real
 * answer from the server (no open shift) still clears it.
 */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getCurrent: vi.fn() }));
vi.mock('../services/shopApi', async (orig) => ({ ...(await orig<object>()), shiftsApi: { getCurrent: api.getCurrent, start: vi.fn() } }));
const auth = vi.hoisted(() => ({ user: { id: 'c1', role: 'pos_cashier' } }));
vi.mock('./AuthContext', () => ({ useAuth: () => auth }));

import { ShiftsProvider, useShifts } from './ShiftsContext';

function Probe() {
  const { currentShift, refreshCurrentShift } = useShifts();
  return (
    <>
      <span data-testid="shift">{currentShift?.id ?? 'none'}</span>
      <button onClick={() => void refreshCurrentShift()}>refresh</button>
    </>
  );
}

describe('ShiftsContext offline', () => {
  beforeEach(() => api.getCurrent.mockReset());

  it('keeps the loaded shift when the service is unreachable; clears it when the server says there is none', async () => {
    api.getCurrent.mockResolvedValueOnce({ id: 'sh-1', status: 'open' });
    render(<ShiftsProvider><Probe /></ShiftsProvider>);
    await waitFor(() => expect(screen.getByTestId('shift').textContent).toBe('sh-1'));
    for (const failure of [
      { error: 'unavailable', status: 503, connectivity: true },
      { error: 'Network error', connectivity: true },
      new TypeError('Failed to fetch'),
    ]) {
      api.getCurrent.mockRejectedValueOnce(failure);
      await act(async () => screen.getByText('refresh').click());
      expect(screen.getByTestId('shift').textContent).toBe('sh-1');
    }
    api.getCurrent.mockResolvedValueOnce(null);
    await act(async () => screen.getByText('refresh').click());
    expect(screen.getByTestId('shift').textContent).toBe('none');
  });

  it('after a reload while offline, uses the open shift this till last loaded for this user', async () => {
    localStorage.clear();
    api.getCurrent.mockResolvedValueOnce({ id: 'sh-2', status: 'open' });
    const first = render(<ShiftsProvider><Probe /></ShiftsProvider>);
    await waitFor(() => expect(screen.getByTestId('shift').textContent).toBe('sh-2'));
    first.unmount();
    api.getCurrent.mockRejectedValueOnce({ error: 'unavailable', status: 503, connectivity: true });
    render(<ShiftsProvider><Probe /></ShiftsProvider>);
    await waitFor(() => expect(screen.getByTestId('shift').textContent).toBe('sh-2'));
  });

  it('clears it on a real refusal (not a connectivity failure)', async () => {
    api.getCurrent.mockResolvedValueOnce({ id: 'sh-1', status: 'open' });
    render(<ShiftsProvider><Probe /></ShiftsProvider>);
    await waitFor(() => expect(screen.getByTestId('shift').textContent).toBe('sh-1'));
    api.getCurrent.mockRejectedValueOnce({ error: 'Forbidden', status: 403 });
    await act(async () => screen.getByText('refresh').click());
    expect(screen.getByTestId('shift').textContent).toBe('none');
  });
});
