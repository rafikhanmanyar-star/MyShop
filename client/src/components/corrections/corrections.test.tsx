import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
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

vi.mock('../../services/correctionsApi', async (orig) => ({ ...(await orig<object>()), correctionsApi: api }));
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', userId: 'u1', username: 'x', name: 'X', role: auth.role, tenantId: 't' } }),
}));

import CorrectionDialog from './CorrectionDialog';
import ApprovalsPage from '../../pages/approvals/ApprovalsPage';

const PREVIEW = {
  preview: {
    entity: 'purchase_bill',
    entityId: 'b1',
    action: 'reverse',
    title: { kindLabel: 'Purchase bill', ref: 'PB-1042', date: '2026-09-20', amount: 2000, status: 'posted' },
    postingDate: '2026-09-25',
    effects: [
      { group: 'stock', label: 'Nido 400g · Main Store', before: 23, after: 3, unit: 'qty' },
      { group: 'money', label: 'Supplier balance (payables)', before: 2000, after: 0, unit: 'money' },
    ],
    warnings: [{ code: 'STOCK_ALREADY_SOLD', text: '12 of 20 units of Nido 400g from bill PB-1042 have already been sold or written off.' }],
    journalLines: [{ accountCode: '21101', accountName: 'Trade Payables', debit: 2000, credit: 0 }],
    numbers: { reversal: 'RV-7' },
  },
  previewHash: 'h1',
  blocking: [],
  approvalRequired: false,
  pendingRequestId: null,
};

const renderDialog = (props: Partial<React.ComponentProps<typeof CorrectionDialog>> = {}) => {
  const onClose = vi.fn();
  const onDone = vi.fn();
  render(
    <MemoryRouter>
      <CorrectionDialog open entity="purchase_bill" id="b1" initialAction="reverse" onClose={onClose} onDone={onDone} {...props} />
    </MemoryRouter>
  );
  return { onClose, onDone };
};

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.audit.mockResolvedValue({ events: [], pending: null });
  api.preview.mockResolvedValue(PREVIEW);
  auth.role = 'admin';
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
});

describe('Corrections dialog', () => {
  it('shows the real preview: title, before → after, the stock-already-sold warning and the reversal button', async () => {
    renderDialog();
    expect(await screen.findByText('Nido 400g · Main Store')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('Purchase bill PB-1042');
    expect(screen.getByText(/12 of 20 units of Nido 400g/)).toHaveClass('bg-warning-soft');
    expect(api.preview).toHaveBeenCalledWith('purchase_bill', 'b1', 'reverse', undefined);
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled(); // no reason yet
  });

  it('needs a reason of 5+ characters, then posts with the preview hash and one request key', async () => {
    api.submit.mockResolvedValue({ status: 'applied', requestId: 'r1', reversal: { id: 'm1', number: 'RV-7' } });
    const { onDone, onClose } = renderDialog();
    await screen.findByText('Nido 400g · Main Store');
    const reason = screen.getByLabelText(/Reason/);
    await userEvent.type(reason, 'dup');
    expect(screen.getByText('Give at least 5 characters.')).toBeInTheDocument();
    await userEvent.type(reason, 'licate bill');
    await userEvent.click(screen.getByRole('button', { name: 'Reverse entry' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const arg = api.submit.mock.calls[0][0];
    expect(arg).toMatchObject({ entity: 'purchase_bill', id: 'b1', action: 'reverse', reason: 'duplicate bill', previewHash: 'h1' });
    expect(arg.idempotencyKey).toMatch(/^corr-/);
    expect(onClose).toHaveBeenCalled();
  });

  it('a blocking reason is shown and the correction cannot be posted', async () => {
    api.preview.mockResolvedValue({ ...PREVIEW, blocking: [{ code: 'CONSUMED_NOT_COVERED', text: 'Only 5 units with a recorded cost are in Main Store.' }] });
    renderDialog();
    expect(await screen.findByRole('alert')).toHaveTextContent('Only 5 units');
    await userEvent.type(screen.getByLabelText(/Reason/), 'duplicate bill');
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled();
  });

  it('a changed preview is shown again before anything posts', async () => {
    const changed = { ...PREVIEW.preview, effects: [{ group: 'stock', label: 'Nido 400g · Main Store', before: 21, after: 1, unit: 'qty' }] };
    api.submit.mockRejectedValueOnce({ status: 409, code: 'PREVIEW_CHANGED', data: { preview: changed, previewHash: 'h2' } });
    renderDialog();
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.type(screen.getByLabelText(/Reason/), 'duplicate bill');
    await userEvent.click(screen.getByRole('button', { name: 'Reverse entry' }));
    expect(await screen.findByText(/changed since you opened it/)).toBeInTheDocument();
    api.submit.mockResolvedValueOnce({ status: 'applied', requestId: 'r1', reversal: { id: 'm1', number: 'RV-7' } });
    await userEvent.click(screen.getByRole('button', { name: 'Reverse entry' }));
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2));
    expect(api.submit.mock.calls[1][0].previewHash).toBe('h2');
    expect(api.submit.mock.calls[1][0].idempotencyKey).not.toBe(api.submit.mock.calls[0][0].idempotencyKey);
  });

  it('Edit without changes yet: lists what can change and continues to the entry\'s own form with the reason', async () => {
    const onContinueEdit = vi.fn();
    renderDialog({ initialAction: 'edit', onContinueEdit });
    await waitFor(() => expect(api.preview).toHaveBeenCalled());
    expect(screen.getByText('Stock on hand for each line')).toBeInTheDocument();
    expect(screen.getByText(/exact figures are shown before anything is posted/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Reason/), 'wrong quantity on line 1');
    await userEvent.click(screen.getByRole('button', { name: 'Continue to edit' }));
    expect(onContinueEdit).toHaveBeenCalledWith('wrong quantity on line 1');
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('cashier with approvals on: approver fields, or send for approval', async () => {
    auth.role = 'pos_cashier';
    api.preview.mockResolvedValue({ ...PREVIEW, approvalRequired: true });
    api.submit.mockResolvedValue({ status: 'pending', requestId: 'r9' });
    renderDialog({ entity: 'khata_payment', id: 'k1' });
    expect(await screen.findByRole('group', { name: /Owner or accountant approval/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Reason/), 'paid twice');
    expect(screen.getByRole('button', { name: 'Reverse entry' })).toBeDisabled(); // approver not entered
    await userEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    await waitFor(() => expect(api.submit).toHaveBeenCalled());
    expect(api.submit.mock.calls[0][0]).toMatchObject({ sendForApproval: true, entity: 'khata_payment' });
  });

  it('owners never see the approval block', async () => {
    api.preview.mockResolvedValue({ ...PREVIEW, approvalRequired: true });
    renderDialog();
    await screen.findByText('Nido 400g · Main Store');
    expect(screen.queryByRole('group', { name: /approval/i })).toBeNull();
  });

  it('Esc closes without posting', async () => {
    const { onClose } = renderDialog();
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });
});

describe('Approvals page', () => {
  const ROW = {
    id: 'q1', entity: 'khata_payment', entityId: 'k1', action: 'reverse', status: 'pending', reason: 'paid twice',
    title: { kindLabel: 'Khata payment', ref: 'KHATA-PAY-1', date: '2026-09-25', amount: 300, status: 'posted' },
    requestedBy: 'Bilal', requestedAt: '2026-09-25T10:00:00Z', approverName: null, decidedAt: null, decisionReason: null,
    reversalNumber: null, correctedNumber: null,
  };

  it('approvers see waiting requests with a live preview and decide', async () => {
    api.requests.mockResolvedValue([ROW]);
    api.requestPreview.mockResolvedValue({ preview: { ...PREVIEW.preview, entity: 'khata_payment' }, previewHash: 'h', blocking: [], changed: false });
    api.approve.mockResolvedValue({ status: 'applied', requestId: 'q1', reversal: { id: 'x', number: 'RV-9' } });
    render(<MemoryRouter><ApprovalsPage /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Reverse Khata payment KHATA-PAY-1/ })).toBeInTheDocument();
    expect(api.requests).toHaveBeenCalledWith('waiting');
    await screen.findByText('Nido 400g · Main Store');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and post' }));
    await waitFor(() => expect(api.approve).toHaveBeenCalledWith('q1', undefined));
  });

  it('cashiers see only their own requests and their status, with no decision buttons', async () => {
    auth.role = 'pos_cashier';
    api.requests.mockResolvedValue([{ ...ROW, status: 'rejected', decisionReason: 'Payment is genuine' }]);
    render(<MemoryRouter><ApprovalsPage /></MemoryRouter>);
    const list = await screen.findByRole('list', { name: 'My requests' });
    expect(within(list).getByText('Rejected')).toBeInTheDocument();
    expect(within(list).getByText('Payment is genuine')).toBeInTheDocument();
    expect(api.requests).toHaveBeenCalledWith('mine');
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
  });
});

describe('copy', () => {
  it('no WP numbers in the corrections UI text', () => {
    const dirs = [__dirname, path.resolve(__dirname, '../../pages/approvals'), path.resolve(__dirname, '../sync')];
    for (const d of dirs) {
      for (const f of fs.readdirSync(d).filter((x) => /\.tsx?$/.test(x) && !x.endsWith('.test.tsx'))) {
        const src = fs.readFileSync(path.join(d, f), 'utf8');
        const strings = src.match(/(['"`])(?:(?!\1).)*\1|>[^<>{}]+</g) ?? [];
        expect(strings.filter((x) => /WP-\d/.test(x)), `${f}`).toEqual([]);
      }
    }
  });
});
