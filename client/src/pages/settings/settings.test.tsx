import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { resolveSettingsSection, settingsNav, settingsSectionLabel } from './settingsSections';
import { settingsCommands } from '../../components/shell/commands';
import { updateView } from './sections/updateState';
import { useSettingsForm } from './useSettingsForm';
import type { SectionLock } from './useSectionLock';
import { confirmLeave, routerPathOf, setLeaveGuard } from './leaveGuard';
import ApprovalsCard from './sections/ApprovalsCard';
import DangerConfirm from './DangerConfirm';
import { DEFAULT_APPROVALS } from '../../shared/settingsAccess';

const labels = (e: 'simple' | 'network' | 'cloud', role: string) => settingsNav(e, role).map((g) => [g.label, g.items.map((i) => i.label)]);

describe('settings registry (plan §2, prototype SETTINGS)', () => {
  it('owner nav per edition, with prototype groups and labels', () => {
    expect(labels('simple', 'admin')).toEqual([
      ['Shop', ['Shop profile', 'Users & access', 'POS & receipts', 'Printers & devices']],
      ['System', ['Backup & restore', 'Accounting', 'Data import / export', 'About & updates']],
    ]);
    expect(labels('network', 'admin')[1][1]).toEqual(['Terminals & network', 'Backup & restore', 'Accounting', 'Data import / export', 'About & updates']);
    expect(labels('cloud', 'admin')).toEqual([
      ['Store', ['Store profile', 'Users & access', 'POS & receipts', 'Printers & devices (this PC)', 'Terminals']],
      ['Online', ['Mobile app & branding', 'Delivery & riders', 'Voice orders']],
      ['Organisation', ['Accounting', 'Data import / export', 'About']],
    ]);
  });

  it('Terminals: usable in Shop Network (WP-05), still unavailable in Cloud; Subscription is hidden', () => {
    const t = settingsNav('network', 'admin').flatMap((g) => g.items).find((i) => i.id === 'terminals');
    expect(t?.unavailableUntil).toBeUndefined();
    expect(settingsNav('cloud', 'admin').flatMap((g) => g.items).find((i) => i.id === 'terminals')?.unavailableUntil).toBe('WP-05');
    expect(settingsNav('cloud', 'admin').flatMap((g) => g.items).some((i) => /Subscription/.test(i.label))).toBe(false);
  });

  it('accountant and cashier see only their sections', () => {
    expect(labels('simple', 'accountant')).toEqual([['System', ['Backup & restore', 'Accounting', 'Data export', 'About & updates']]]);
    expect(labels('network', 'accountant')).toEqual([['System', ['Backup & restore', 'Accounting', 'Data export', 'About & updates']]]);
    expect(labels('cloud', 'accountant')).toEqual([['Organisation', ['Accounting', 'Data export', 'About']]]);
    expect(labels('cloud', 'admin')[2][1]).toContain('Data import / export');
    expect(labels('network', 'pos_cashier')).toEqual([
      ['Shop', ['Printers & devices']],
      ['System', ['About & updates']],
    ]);
  });

  it('redirects /settings and disallowed or unknown sections to the first allowed one', () => {
    expect(resolveSettingsSection(undefined, 'simple', 'admin')).toEqual({ section: 'profile', redirected: false });
    expect(resolveSettingsSection('users', 'simple', 'pos_cashier')).toEqual({ section: 'printers', redirected: true });
    expect(resolveSettingsSection('data', 'network', 'accountant')).toEqual({ section: 'data', redirected: false });
    expect(resolveSettingsSection('users', 'cloud', 'accountant')).toEqual({ section: 'accounting', redirected: true });
    expect(resolveSettingsSection('mobile', 'simple', 'admin')).toEqual({ section: 'profile', redirected: true });
    expect(resolveSettingsSection('nope', 'cloud', 'accountant')).toEqual({ section: 'accounting', redirected: true });
    expect(resolveSettingsSection('pos', 'cloud', 'admin')).toEqual({ section: 'pos', redirected: false });
    expect(settingsSectionLabel('cloud', 'profile')).toBe('Store profile');
  });

  it('command palette gets one entry per allowed section', () => {
    const cmds = settingsCommands('simple', 'pos_cashier');
    expect(cmds.map((c) => [c.label, c.path])).toEqual([
      ['Settings › Printers & devices', '/settings/printers'],
      ['Settings › About & updates', '/settings/about'],
    ]);
    expect(settingsCommands('network', 'admin')).toHaveLength(9);
    expect(settingsCommands('cloud', 'admin')).toHaveLength(11);
  });
});

describe('About update states', () => {
  it.each([
    [null, 'none', 'Not checked yet'],
    [{ status: 'not-available' }, 'none', 'Up to date'],
    [{ status: 'checking' }, 'checking', 'Checking…'],
    [{ status: 'available', version: '1.2.1' }, 'available', '1.2.1 available'],
    [{ status: 'downloading', percent: 61.4 }, 'downloading', 'Downloading…'],
    [{ status: 'downloaded' }, 'ready', 'Ready to install'],
    [{ status: 'error', message: 'x' }, 'error', 'Check failed'],
  ])('%j → %s', (payload, state, badge) => {
    const v = updateView(payload as any);
    expect(v.state).toBe(state);
    expect(v.badge).toBe(badge);
  });
  it('clamps download percent', () => {
    expect(updateView({ status: 'downloading', percent: 140 }).percent).toBe(100);
    expect(updateView({ status: 'downloading', percent: 61.4 }).percent).toBe(61);
  });
});

function fakeLock(acquireResult: boolean): SectionLock & { acquire: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> } {
  return { status: 'free', holder: null, acquire: vi.fn(async () => acquireResult), release: vi.fn(), retry: vi.fn(async () => {}) } as any;
}

describe('useSettingsForm', () => {
  it('tracks dirty, takes the lock on the first change, discards and releases', async () => {
    const lock = fakeLock(true);
    const { result } = renderHook(() => useSettingsForm({ load: async () => ({ a: 1 }), save: async () => undefined, lock, canEdit: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.dirty).toBe(false);
    act(() => result.current.update({ a: 2 }));
    expect(result.current.dirty).toBe(true);
    expect(lock.acquire).toHaveBeenCalledTimes(1);
    act(() => result.current.discard());
    expect(result.current.value).toEqual({ a: 1 });
    expect(lock.release).toHaveBeenCalled();
  });

  it('undoes the change when another user holds the lock', async () => {
    const lock = fakeLock(false);
    const { result } = renderHook(() => useSettingsForm({ load: async () => ({ a: 1 }), save: async () => undefined, lock, canEdit: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.update({ a: 2 }));
    await waitFor(() => expect(result.current.value).toEqual({ a: 1 }));
  });

  it('readers never change values or lock', async () => {
    const lock = fakeLock(true);
    const { result } = renderHook(() => useSettingsForm({ load: async () => ({ a: 1 }), save: async () => undefined, lock, canEdit: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.update({ a: 2 }));
    expect(result.current.value).toEqual({ a: 1 });
    expect(lock.acquire).not.toHaveBeenCalled();
    expect(result.current.editable).toBe(false);
  });

  it('saves, clears dirty, releases the lock; validation blocks saving', async () => {
    const lock = fakeLock(true);
    const save = vi.fn(async () => undefined);
    const onError = vi.fn();
    const { result } = renderHook(() =>
      useSettingsForm({ load: async () => ({ a: 1 }), save, lock, canEdit: true, onError, validate: (v: { a: number }) => (v.a < 0 ? 'bad' : null) })
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.update({ a: -1 }));
    await act(async () => void (await result.current.submit()));
    expect(onError).toHaveBeenCalledWith('bad');
    expect(save).not.toHaveBeenCalled();
    act(() => result.current.update({ a: 3 }));
    await act(async () => void (await result.current.submit()));
    expect(save).toHaveBeenCalledWith({ a: 3 }, { a: 1 });
    expect(result.current.dirty).toBe(false);
    expect(lock.release).toHaveBeenCalled();
  });
});

describe('leave guard', () => {
  it('asks the registered guard; none means leave', async () => {
    expect(await confirmLeave()).toBe(true);
    const off = setLeaveGuard(async () => false);
    expect(await confirmLeave()).toBe(false);
    off();
    expect(await confirmLeave()).toBe(true);
  });
  it('reads router paths from BrowserRouter and HashRouter links', () => {
    const a = document.createElement('a');
    a.setAttribute('href', '/khata');
    expect(routerPathOf(a)).toBe('/khata');
    a.setAttribute('href', '#/settings/about');
    expect(routerPathOf(a)).toBe('/settings/about');
    a.setAttribute('href', 'https://example.com/x');
    expect(routerPathOf(a)).toBeNull();
  });
});

describe('Approvals card (decision Q2)', () => {
  it('shows four switches, all off; corrections (WP-17), price override and the discount limit (WP-08) can be turned on; plain words (no WP numbers)', () => {
    const onChange = vi.fn();
    render(<ApprovalsCard approvals={DEFAULT_APPROVALS} onChange={onChange} readOnly={false} />);
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(4);
    boxes.forEach((b) => expect(b).not.toBeChecked());
    expect(boxes.map((b) => (b as HTMLInputElement).disabled)).toEqual([true, false, false, false]);
    expect(screen.getAllByText('Off')).toHaveLength(4);
    expect(screen.getAllByText(/^Not available yet:/)).toHaveLength(1);
    fireEvent.click(boxes[1]);
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_APPROVALS, corrections: true });
    onChange.mockClear();
    expect(document.body.textContent).not.toMatch(/WP-[0-9]/);
    // The owning WP stays traceable for the report, out of sight.
    expect([...document.querySelectorAll('[data-owner]')].map((e) => e.getAttribute('data-owner'))).toEqual(['WP-16']);
    fireEvent.click(boxes[0]); // expenses is still locked
    expect(onChange).not.toHaveBeenCalled();
  });
  it('becomes enableable once a switch is enforced', () => {
    const onChange = vi.fn();
    const enforcement = {
      expenses: { enforcedBy: 'WP-16', enforced: true },
      corrections: { enforcedBy: 'WP-17', enforced: false },
      priceOverride: { enforcedBy: 'WP-08', enforced: false },
      discountsAbovePct: { enforcedBy: 'WP-08', enforced: false },
    };
    render(<ApprovalsCard approvals={DEFAULT_APPROVALS} enforcement={enforcement} onChange={onChange} readOnly={false} />);
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_APPROVALS, expenses: true });
  });
});

describe('DangerConfirm', () => {
  it('enables the action only when the shop name is typed exactly', () => {
    const onConfirm = vi.fn();
    render(
      <DangerConfirm open title="Restore?" warning="Data after the backup is lost." shopName="Karim General Store" confirmLabel="Restore" onCancel={() => {}} onConfirm={onConfirm} />
    );
    const btn = screen.getByRole('button', { name: 'Restore' });
    expect(btn).toBeDisabled();
    const input = screen.getByLabelText('Type the shop name to confirm');
    fireEvent.change(input, { target: { value: 'Karim' } });
    expect(btn).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Karim General Store' } });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(onConfirm).toHaveBeenCalled();
  });
});

// --- Layout: routes and role redirects -------------------------------------------------------
const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', userId: 'u1', name: 'Karim', username: 'karim', role: auth.role } }) }));
vi.mock('../../config/edition', async (orig) => ({ ...(await orig<any>()), EDITION: 'simple' }));
// Sections are stubbed: this block checks routing only.
vi.mock('./sections/ProfileSection', () => ({ default: (p: any) => <p>section:{p.label}</p> }));
vi.mock('./sections/PrintersSection', () => ({ default: (p: any) => <p>section:{p.label}:{String(p.canEdit)}</p> }));
vi.mock('./sections/BackupSection', () => ({ default: (p: any) => <p>section:{p.label}</p> }));
vi.mock('./sections/AboutSection', () => ({ default: (p: any) => <p>section:{p.label}</p> }));
vi.mock('./sections/DataSection', () => ({ default: (p: any) => <p>section:{p.label}</p> }));

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname}</output>;
}

async function renderAt(path: string) {
  const { default: SettingsLayout } = await import('./SettingsLayout');
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings" element={<SettingsLayout />} />
        <Route path="/settings/:section" element={<SettingsLayout />} />
      </Routes>
      <Where />
    </MemoryRouter>
  );
}

describe('SettingsLayout routes', () => {
  it('owner: /settings opens Shop profile', async () => {
    auth.role = 'admin';
    await renderAt('/settings');
    expect(await screen.findByText('section:Shop profile')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/profile');
    expect(screen.getByRole('link', { name: 'Shop profile' })).toHaveAttribute('aria-current', 'page');
  });
  it('cashier deep link to Users goes to Printers, read-only', async () => {
    auth.role = 'pos_cashier';
    await renderAt('/settings/users');
    expect(await screen.findByText('section:Printers & devices:false')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/printers');
    expect(screen.queryByRole('link', { name: 'Users & access' })).toBeNull();
  });
  it('accountant opens Data export (decision Q1: export yes, import owner-only)', async () => {
    auth.role = 'accountant';
    await renderAt('/settings/data');
    expect(await screen.findByText('section:Data export')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Data export' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Data import / export' })).toBeNull();
  });
});
