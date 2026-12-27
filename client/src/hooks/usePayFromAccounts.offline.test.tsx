/**
 * UAT F17: a till that opens Sell (or reloads) while the MyShop service is unreachable still has its cash account,
 * from the last list it loaded, so it can take a cash sale offline. A real empty answer from the server is not
 * replaced by the kept list.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ coa: vi.fn(), banks: vi.fn() }));
vi.mock('../services/shopApi', () => ({ accountingApi: { getPayFromAccounts: api.coa }, shopApi: { getBankAccounts: api.banks } }));
vi.mock('../services/posOfflineDb', () => ({ getTenantId: () => 't1' }));

import { usePayFromAccounts } from './usePayFromAccounts';

const CASH = { id: 'acc-cash', code: '11101', name: 'Cash on Hand', type: 'Asset', is_active: true };
const down = { error: 'unavailable', status: 503, connectivity: true };

describe('usePayFromAccounts offline', () => {
  beforeEach(() => {
    localStorage.clear();
    api.coa.mockReset();
    api.banks.mockReset();
  });

  it('keeps the last list and uses it when the service is unreachable', async () => {
    api.coa.mockResolvedValueOnce([CASH]);
    api.banks.mockResolvedValueOnce([]);
    const online = renderHook(() => usePayFromAccounts());
    await waitFor(() => expect(online.result.current.payFromAccounts.length).toBeGreaterThan(0));
    const loaded = online.result.current.payFromAccounts;
    online.unmount();

    // Sell opened again (or the page reloaded) while offline.
    api.coa.mockRejectedValue(down);
    api.banks.mockRejectedValue(new TypeError('Failed to fetch'));
    const offline = renderHook(() => usePayFromAccounts());
    await waitFor(() => expect(offline.result.current.loading).toBe(false));
    expect(offline.result.current.payFromAccounts).toEqual(loaded);
  });

  it('with nothing kept yet, offline gives no accounts (as before)', async () => {
    api.coa.mockRejectedValue(down);
    api.banks.mockRejectedValue(down);
    const { result } = renderHook(() => usePayFromAccounts());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.payFromAccounts).toEqual([]);
  });

  it('a real empty answer from the server is shown as empty, not replaced by the kept list', async () => {
    api.coa.mockResolvedValueOnce([CASH]);
    api.banks.mockResolvedValueOnce([]);
    const first = renderHook(() => usePayFromAccounts());
    await waitFor(() => expect(first.result.current.payFromAccounts.length).toBeGreaterThan(0));
    api.coa.mockResolvedValueOnce([]);
    api.banks.mockResolvedValueOnce([]);
    await act(async () => { await first.result.current.reload(); });
    expect(first.result.current.payFromAccounts).toEqual([]);
  });
});
