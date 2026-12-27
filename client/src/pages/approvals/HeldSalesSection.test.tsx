/**
 * Held offline sales (owner card): a post needs a preview of the same choice first (the preview shows the journal,
 * Cash on Hand, stock, drawer and the unchanged closed Z); Decline is only possible when the owner says the goods are
 * still in the shop and no cash was kept — and, when the closed shift counted an overage, that the overage is not
 * from this sale. Resolved ones stay listed.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ list: vi.fn(), preview: vi.fn(), post: vi.fn(), decline: vi.fn() }));
vi.mock('../../services/shopApi', async (orig) => ({
  ...(await orig<object>()),
  heldSalesApi: api,
  shiftsApi: { list: async () => [{ id: 'sh-open', status: 'open', cashier_name: 'Cashier1', terminal_name: 'Main Terminal' }] },
}));

import HeldSalesSection from './HeldSalesSection';

const HELD = {
  id: 'h1', saleNumber: 'SALE-OFF-sn-1', status: 'held', rungAt: '2026-09-27T13:18:26Z', firstSeenAt: '2026-09-27T13:38:00Z', lastSeenAt: '2026-09-27T13:40:00Z',
  attempts: 2, cashier: 'Checklist Cashier', grandTotal: 120, cashAmount: 120, reason: 'That shift is closed.', reasonCode: 'DRAWER_CLOSED',
  items: [{ productId: 'p1', name: 'Jaran', quantity: 1, unitPrice: 120, subtotal: 120 }], tenders: [{ method: 'Cash', amount: 120 }],
  requestedShift: { id: 'sh-closed', status: 'closed', cashier: 'checklist', terminal: 'Checklist Counter', openedAt: '2026-09-27T13:00:00Z', closedAt: '2026-09-27T13:30:00Z',
    openingCash: 1000, expectedAtClose: 1000, countedAtClose: 1120, varianceAtClose: 120, overageAvailable: 120 },
  everPosted: null,
};
const PREVIEW = {
  mode: 'closed_shift', drawer: null,
  lines: [
    { source: 'POS', code: '11101', account: 'Cash on Hand', debit: 120, credit: 0 },
    { source: 'POS', code: '41001', account: 'Sales', debit: 0, credit: 120 },
    { source: 'HeldSale', code: '11101', account: 'Cash on Hand', debit: 0, credit: 120 },
    { source: 'HeldSale', code: '71004', account: 'Cash Overage Income', debit: 120, credit: 0 },
  ],
  cashOnHand: { before: -5205, after: -5205 }, storedCash: { before: -5205, after: -5205 },
  stock: [{ productId: 'p1', name: 'Jaran', before: 159, after: 158 }],
  closedShift: { shiftId: 'sh-closed', overageBefore: 120, overageAfter: 0, zUnchanged: true },
};

describe('Held offline sales card', () => {
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset());
    api.list.mockResolvedValue([HELD]);
    api.preview.mockResolvedValue(PREVIEW);
    api.post.mockResolvedValue({ heldId: 'h1', saleId: 's1' });
    api.decline.mockResolvedValue({ status: 'declined' });
  });

  it('posts only after a preview of the same choice; the preview shows cash, stock and the unchanged Z', async () => {
    const u = userEvent.setup();
    render(<HeldSalesSection />);
    await u.click(await screen.findByLabelText(/counted at that shift's close/));
    await u.type(screen.getByLabelText('Reason'), 'Counted at close');
    const post = screen.getByRole('button', { name: 'Post today' });
    expect(post).toBeDisabled();
    await u.click(screen.getByRole('button', { name: 'Preview' }));
    expect(api.preview).toHaveBeenCalledWith('h1', { mode: 'closed_shift', shiftId: undefined, note: undefined });
    const panel = await screen.findByLabelText('Preview of this post');
    expect(panel).toHaveTextContent(/Cash on Hand: .*5,205.* → .*5,205.* \(unchanged\)/);
    expect(panel).toHaveTextContent(/Stock of Jaran: 159 → 158/);
    expect(panel).toHaveTextContent(/overage .*120.* → .*0.* · its Z report unchanged/);
    expect(post).toBeEnabled();
    // Changing the choice needs a new preview.
    await u.click(screen.getByLabelText(/It is in an open drawer/));
    expect(post).toBeDisabled();
    await u.click(screen.getByLabelText(/counted at that shift's close/));
    expect(post).toBeEnabled();
    await u.click(post);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('h1', { mode: 'closed_shift', shiftId: undefined, note: undefined, reason: 'Counted at close' }));
  });

  it('declines only a sale that did not happen, and only once the overage is said not to be from it', async () => {
    const u = userEvent.setup();
    render(<HeldSalesSection />);
    await u.type(await screen.findByLabelText('Reason'), 'Customer returned it at once');
    const decline = screen.getByRole('button', { name: 'Decline (not posted)' });
    expect(decline).toBeDisabled();
    const goods = screen.getByText(/Did the customer take the goods/).closest('div')!;
    const cash = screen.getByText(/Is any cash from this sale in the shop/).closest('div')!;
    await u.click(goods.querySelectorAll('input')[0]); // Yes
    expect(screen.getByText(/This sale happened: post it/)).toBeTruthy();
    expect(decline).toBeDisabled();
    await u.click(goods.querySelectorAll('input')[2]); // Don't know
    await u.click(cash.querySelectorAll('input')[1]); // No
    expect(screen.getByText(/Find out first/)).toBeTruthy();
    expect(decline).toBeDisabled();
    await u.click(goods.querySelectorAll('input')[1]); // No
    expect(decline).toBeDisabled(); // the 120 overage is not yet said not to be from it
    await u.click(screen.getByLabelText(/overage is/));
    expect(decline).toBeEnabled();
    await u.click(decline);
    await waitFor(() => expect(api.decline).toHaveBeenCalledWith('h1', { reason: 'Customer returned it at once', goodsTaken: 'no', cashKept: 'no', overageNotThisSale: true }));
  });

  it('lists resolved held sales with what was decided', async () => {
    api.list.mockResolvedValue([
      { ...HELD, id: 'h2', saleNumber: 'SALE-OFF-sn-2', status: 'declined', resolvedAt: '2026-09-27T14:00:00Z',
        resolution: { mode: 'declined', reason: 'Customer returned it', goodsTaken: 'no', cashKept: 'no', overageAtDecline: 120, overageNotThisSale: true } },
    ]);
    const u = userEvent.setup();
    render(<HeldSalesSection />);
    await u.click(await screen.findByText('Resolved held sales (1)'));
    expect(screen.getByLabelText('Resolved SALE-OFF-sn-2')).toHaveTextContent(/declined.*goods were not taken and no cash was kept.*overage is not from it and stays unexplained.*Nothing was booked/);
  });
});
