/**
 * "Changes not saved" on a till: a held offline sale tells the cashier the owner decides it (a cashier cannot open
 * Approvals) and cannot be discarded; the owner gets the link. A declined one can be dismissed.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: { id: 'c1', role: 'pos_cashier' } as { id: string; role: string } }));
const issues = vi.hoisted(() => ({ list: [] as any[] }));
vi.mock('../../context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../ui/ConfirmDialog', () => ({ useConfirm: () => async () => true }));
vi.mock('../../offline/syncIssues', () => ({ SYNC_ISSUES_EVENT: 'x', listSyncIssues: async () => issues.list, discardSyncIssue: vi.fn() }));

import SyncIssues from './SyncIssues';

const held = { source: 'sale', localId: 'q1', label: 'Offline sale waiting for the owner: SALE-OFF-1 Rs 120', message: 'Held', createdAt: '2026-09-27T14:31:33Z', route: '/approvals', routeLabel: 'Open Approvals', canDiscard: false };
const declined = { ...held, localId: 'q2', label: 'Offline sale declined by the owner: SALE-OFF-2 Rs 120', canDiscard: true, routeLabel: 'Open Approvals (declined)' };

describe('Changes not saved: held offline sales', () => {
  beforeEach(() => { issues.list = [held, declined]; });

  it('a cashier is told the owner decides; no Approvals link; held cannot be discarded, declined can be dismissed', async () => {
    auth.user = { id: 'c1', role: 'pos_cashier' };
    render(<MemoryRouter><SyncIssues /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: '2 changes not saved' }));
    expect(screen.getAllByText(/Held-sale decisions are unavailable/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Open Approvals/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Dismiss…' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Discard…' })).toBeNull();
  });

  it('an owner cannot navigate to unsupported held-sale decisions', async () => {
    auth.user = { id: 'o1', role: 'admin' };
    render(<MemoryRouter><SyncIssues /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: '2 changes not saved' }));
    expect(screen.queryByRole('button', { name: /Open Approvals/ })).toBeNull();
    expect(screen.getAllByText(/Held-sale decisions are unavailable/)).toHaveLength(2);
  });
});
