/**
 * Sale and return correction states (WP-17b plan §7). Reachable in Simple: sale Reverse, return Reverse,
 * "Partial return instead", a Simple cashier's approval block, "Reverse these returns first", manual-review
 * refusals, Edit shown unavailable. Not reachable in the app yet: the Network and Cloud dialog states (the server
 * refuses sale and return corrections there with COUNTER_IDENTITY_REQUIRED until counter identity and
 * server-controlled shifts exist); they are rendered here from seeded previews and marked unreachable.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const api = vi.hoisted(() => ({
  preview: vi.fn(),
  submit: vi.fn(),
  audit: vi.fn(),
  requests: vi.fn(),
  requestPreview: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  requestCount: vi.fn(),
}));
const auth = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('../../../services/correctionsApi', async (orig) => ({ ...(await orig<object>()), correctionsApi: api }));
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', userId: 'u1', username: 'x', name: 'X', role: auth.role, tenantId: 't' } }),
}));

import CorrectionDialog from '../../corrections/CorrectionDialog';
import SalesCorrectionTable from './SalesCorrectionTable';
import { useSaleCorrection } from './useSaleCorrection';

const EDIT_TEXT = 'Editing a sale arrives with the POS sale editor. Reverse the sale and sell again, or use a partial return.';

const salePreview = (over: Record<string, unknown> = {}) => ({
  preview: {
    entity: 'sale',
    entityId: 's1',
    action: 'reverse',
    title: { kindLabel: 'Sale', ref: 'S-1165', date: '2026-09-25', amount: 990, status: 'posted' },
    postingDate: '2026-09-26',
    effects: [
      { group: 'stock', label: 'Nido 400g · Main Store', before: 3, after: 5, unit: 'qty' },
      { group: 'money', label: 'Cash drawer', before: 12000, after: 11010, unit: 'money' },
      { group: 'links', label: 'Posts to the open shift of Ali Raza (opened 26 Sep 09:00)' },
    ],
    warnings: [{ code: 'SHIFT_CLOSED', text: "The sale's shift is closed. Its Z-slip does not change; the reversal is shown as a correction where it posts." }],
    journalLines: [{ accountCode: '41001', accountName: 'Retail Sales', debit: 990, credit: 0 }],
    numbers: { reversal: 'RV-9' },
  },
  previewHash: 'h1',
  blocking: [],
  approvalRequired: false,
  pendingRequestId: null,
  ...over,
});

const returnPreview = (over: Record<string, unknown> = {}) => {
  const p = salePreview(over);
  return { ...p, preview: { ...p.preview, entity: 'sales_return', entityId: 'r1', title: { kindLabel: 'Sales return', ref: 'SR-12', date: '2026-09-25', amount: 300, status: 'posted' } } };
};

function dialog(props: Partial<React.ComponentProps<typeof CorrectionDialog>> = {}) {
  const handlers = { onClose: vi.fn(), onDone: vi.fn(), onPartialReturn: vi.fn(), onOpenLinked: vi.fn() };
  render(
    <MemoryRouter>
      <CorrectionDialog open entity="sale" id="s1" initialAction="reverse" {...handlers} {...props} />
    </MemoryRouter>
  );
  return handlers;
}

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.audit.mockResolvedValue({ events: [{ at: '2026-09-25T11:20:00Z', text: 'Posted by Karim' }, { at: '2026-09-25T11:20:00Z', text: 'Printed' }], pending: null });
  api.preview.mockResolvedValue(salePreview());
  auth.role = 'admin';
});

describe('sale Reverse (Simple, reachable)', () => {
  it('shows the real preview with the shift line; Edit is shown unavailable with its reason and cannot be chosen', async () => {
    dialog();
    expect(await screen.findByText('Nido 400g · Main Store')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('Sale S-1165');
    expect(screen.getByText('Posts to the open shift of Ali Raza (opened 26 Sep 09:00)')).toBeInTheDocument();
    expect(screen.getByText(/Its Z-slip does not change/)).toBeInTheDocument();
    const edit = screen.getByRole('radio', { name: /Edit this entry/ });
    expect(edit).toBeDisabled();
    expect(screen.getByText(`Not available: ${EDIT_TEXT}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue to edit' })).toBeNull();
    expect(api.preview).toHaveBeenCalledWith('sale', 's1', 'reverse', undefined);
    expect(api.preview).not.toHaveBeenCalledWith('sale', 's1', 'edit', expect.anything());
  });

  it('Edit stays unavailable even when the caller asks for it (initialAction edit): the reversal is what loads', async () => {
    dialog({ initialAction: 'edit', onContinueEdit: vi.fn() });
    await screen.findByText('Nido 400g · Main Store');
    expect(screen.getByRole('radio', { name: /Reverse \(cancel\) this entry/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Edit this entry/ })).toBeDisabled();
    expect(api.preview).toHaveBeenCalledTimes(1);
    expect(api.preview).toHaveBeenCalledWith('sale', 's1', 'reverse', undefined);
  });

  it('reverses with a reason, the preview hash and one request key', async () => {
    api.submit.mockResolvedValue({ status: 'applied', requestId: 'q1', reversal: { id: 'm1', number: 'RV-9' } });
    const h = dialog();
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Customer cancelled the whole order');
    await userEvent.click(screen.getByRole('button', { name: 'Reverse entry' }));
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect(api.submit.mock.calls[0][0]).toMatchObject({ entity: 'sale', id: 's1', action: 'reverse', previewHash: 'h1', reason: 'Customer cancelled the whole order' });
    expect(h.onDone).toHaveBeenCalled();
  });

  it('"Partial return instead" hands over to the return form without posting anything or needing a reason', async () => {
    const h = dialog();
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.click(screen.getByRole('radio', { name: /Partial return instead/ }));
    expect(screen.getByText(/The Sales Return form opens with this sale selected/)).toBeInTheDocument();
    const go = screen.getByRole('button', { name: 'Continue to return' });
    expect(go).toBeEnabled();
    await userEvent.click(go);
    expect(h.onPartialReturn).toHaveBeenCalledWith('S-1165');
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('"Reverse these returns first": the refusal lists each return with a button that opens it; Reverse is disabled', async () => {
    api.preview.mockResolvedValue(salePreview({
      blocking: [{
        code: 'SALE_HAS_RETURNS',
        text: 'Reverse these returns first: SR-12 (25 Sep, Rs 300), SR-14 (26 Sep, Rs 150). Then this sale can be reversed.',
        links: [{ entity: 'sales_return', id: 'r12', label: 'SR-12' }, { entity: 'sales_return', id: 'r14', label: 'SR-14' }],
      }],
    }));
    const h = dialog();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Reverse these returns first: SR-12');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Customer cancelled the order');
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled();
    await userEvent.click(within(alert).getByRole('button', { name: 'Correct SR-14…' }));
    expect(h.onOpenLinked).toHaveBeenCalledWith('sales_return', 'r14');
  });

  it('needs manual review: a split tender with khata is refused with its message and nothing can be posted', async () => {
    api.preview.mockResolvedValue(salePreview({
      blocking: [{ code: 'SPLIT_KHATA_LEGACY', text: 'Sale S-1165 was paid partly on khata but posted as cash, with no khata entry. It needs a manual accounting review before it can be corrected.' }],
    }));
    dialog();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/^Needs manual review/);
    expect(alert).toHaveTextContent('Sale S-1165 was paid partly on khata but posted as cash, with no khata entry. It needs a manual accounting review before it can be corrected.');
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled();
  });

  it('a Simple cashier gets the approval block: approver fields, or send for approval', async () => {
    auth.role = 'pos_cashier';
    api.preview.mockResolvedValue(salePreview({ approvalRequired: true }));
    api.submit.mockResolvedValue({ status: 'pending', requestId: 'q2' });
    dialog();
    await screen.findByText('Nido 400g · Main Store');
    expect(screen.getByRole('group', { name: 'Owner or accountant approval' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Reason/), 'Wrong customer billed');
    await userEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    await waitFor(() => expect(api.submit.mock.calls[0][0]).toMatchObject({ entity: 'sale', action: 'reverse', sendForApproval: true }));
  });
});

describe('sales return Reverse (Simple, reachable)', () => {
  it('reverse only: Edit unavailable, no partial-return choice; the return-khata mismatch is refused for manual review', async () => {
    api.preview.mockResolvedValue(returnPreview({
      blocking: [{ code: 'RETURN_KHATA_MISMATCH', text: 'Return SR-12 was recorded twice (refunded by cash and credited on khata). It needs a manual accounting review before it can be corrected.' }],
    }));
    dialog({ entity: 'sales_return', id: 'r1' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/^Needs manual review/);
    expect(alert).toHaveTextContent('Return SR-12 was recorded twice (refunded by cash and credited on khata). It needs a manual accounting review before it can be corrected.');
    expect(screen.getByRole('dialog')).toHaveTextContent('Sales return SR-12');
    expect(screen.getByRole('radio', { name: /Edit this entry/ })).toBeDisabled();
    expect(screen.queryByRole('radio', { name: /Partial return instead/ })).toBeNull();
  });
});

describe('Network and Cloud states (not reachable in the app: the server refuses them until counter identity exists)', () => {
  it('what the app shows today in Network and Cloud: the server refusal, with Reverse disabled', async () => {
    api.preview.mockResolvedValue(salePreview({
      blocking: [{ code: 'COUNTER_IDENTITY_REQUIRED', text: 'Sale and return corrections are made at a paired counter with an open shift. They become available when counter pairing arrives.' }],
    }));
    dialog();
    expect(await screen.findByRole('alert')).toHaveTextContent('made at a paired counter with an open shift');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Customer cancelled the order');
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled();
  });

  it('seeded: the Network cashier approval state (c-network-cashier-sale-reverse-approval) renders from the shared parts — unreachable in the app', async () => {
    auth.role = 'pos_cashier';
    api.preview.mockResolvedValue(salePreview({ approvalRequired: true }));
    dialog();
    await screen.findByText('Nido 400g · Main Store');
    expect(screen.getByRole('group', { name: 'Owner or accountant approval' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Edit this entry/ })).toBeDisabled(); // the prototype's Edit states belong to the POS sale editor
  });
});

describe('Sales & Returns list', () => {
  const rows = [
    { id: 's1', saleNumber: 'S-1165', createdAt: '2026-09-25T11:20:00Z', grandTotal: 990, status: 'Completed', paymentMethod: 'Cash' },
    { id: 's2', saleNumber: 'S-1164', createdAt: '2026-09-25T10:00:00Z', grandTotal: 500, status: 'Completed', correctionStatus: 'reversed', reversedById: 'm1' },
    { id: 'm1', saleNumber: 'RV-9', createdAt: '2026-09-26T09:00:00Z', grandTotal: -500, status: 'Completed', correctionStatus: 'reversal', reversesId: 's2' },
    { id: 's3', saleNumber: 'S-1163', createdAt: '2026-09-24T10:00:00Z', grandTotal: 200, status: 'Refunded' },
  ];

  it('marks reversed sales and their reversals; only uncorrected sales can be corrected, only completed ones returned', async () => {
    const onCorrect = vi.fn();
    const onReturn = vi.fn();
    render(<SalesCorrectionTable sales={rows} loading={false} onCorrect={onCorrect} onReturn={onReturn} />);
    expect(screen.getByText('Reversed · RV-9')).toBeInTheDocument();
    expect(screen.getByText('Reversal of S-1164')).toBeInTheDocument();
    expect(screen.getByText((t) => t.startsWith('−') && t.endsWith(' 500'))).toBeInTheDocument(); // the reversal is negative
    expect(screen.getByRole('button', { name: 'Correct sale S-1165' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Correct sale S-1164' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Correct sale RV-9' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Correct sale S-1163' })).toBeInTheDocument(); // the server lists its returns
    expect(screen.queryByRole('button', { name: 'Return items of sale S-1163' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Return items of sale S-1165' }));
    expect(onReturn).toHaveBeenCalledWith('S-1165');
    await userEvent.click(screen.getByRole('button', { name: 'Correct sale S-1165' }));
    expect(onCorrect).toHaveBeenCalledWith('s1');
  });

  function Host() {
    const c = useSaleCorrection(() => undefined);
    const loc = useLocation();
    return (
      <>
        <span data-testid="loc">{`${loc.pathname}|${(loc.state as any)?.prefillInvoice ?? ''}`}</span>
        {c.dialog}
      </>
    );
  }

  it('?correct=sale:<id> opens the dialog; a linked return opens in its place; partial return goes to the return form with the sale', async () => {
    api.preview.mockImplementation(async (entity: string) =>
      entity === 'sale'
        ? salePreview({ blocking: [{ code: 'SALE_HAS_RETURNS', text: 'Reverse these returns first: SR-12 (25 Sep, Rs 300). Then this sale can be reversed.', links: [{ entity: 'sales_return', id: 'r12', label: 'SR-12' }] }] })
        : returnPreview()
    );
    render(
      <MemoryRouter initialEntries={['/sales-returns?correct=sale:s1']}>
        <Routes>
          <Route path="*" element={<Host />} />
        </Routes>
      </MemoryRouter>
    );
    const alert = await screen.findByRole('alert');
    await userEvent.click(within(alert).getByRole('button', { name: 'Correct SR-12…' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Sales return SR-12'));
    expect(api.preview).toHaveBeenLastCalledWith('sales_return', 'r12', 'reverse', undefined);
  });

  it('partial return from the list dialog navigates to the return form with the sale number', async () => {
    render(
      <MemoryRouter initialEntries={['/sales-returns?correct=sale:s1']}>
        <Routes>
          <Route path="*" element={<Host />} />
        </Routes>
      </MemoryRouter>
    );
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.click(screen.getByRole('radio', { name: /Partial return instead/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to return' }));
    await waitFor(() => expect(screen.getByTestId('loc')).toHaveTextContent('/sales-returns/new|S-1165'));
  });
});

describe('copy', () => {
  it('no WP numbers in the sales and returns correction UI text', () => {
    for (const f of fs.readdirSync(__dirname).filter((x) => /\.tsx?$/.test(x) && !x.endsWith('.test.tsx'))) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
      const strings = src.match(/(['"`])(?:(?!\1).)*\1|>[^<>{}]+</g) ?? [];
      expect(strings.filter((x) => /WP-\d/.test(x)), `${f}`).toEqual([]);
    }
  });
});
