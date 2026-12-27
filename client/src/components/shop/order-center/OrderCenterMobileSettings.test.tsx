/**
 * Order Center → Mobile settings shows the Settings › Mobile app section itself (not the old panel): the owner edits
 * and saves with the shared footer, a cashier reads only, and unsaved changes are reported so the slide-over can ask.
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const lockApi = vi.hoisted(() => ({ getLock: vi.fn(), lock: vi.fn(), releaseOnUnload: vi.fn() }));
const mobile = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn(), getBranding: vi.fn(), updateBranding: vi.fn(), getQRCode: vi.fn() }));
const auth = vi.hoisted(() => ({ user: { id: 'u1', role: 'admin', name: 'Owner', username: 'owner' } as any }));

vi.mock('../../../pages/settings/settingsApi', () => ({ settingsApi: lockApi }));
vi.mock('../../../services/mobileOrdersApi', () => ({ mobileOrdersApi: mobile }));
vi.mock('../../../services/shopApi', () => ({ shopApi: { getBranches: vi.fn(async () => []), uploadImage: vi.fn() } }));
vi.mock('../../../context/MobileOrdersContext', () => ({ useMobileOrders: () => ({ loadSettings: vi.fn(async () => {}), loadBranding: vi.fn(async () => {}) }) }));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../../../config/edition', async (orig) => ({ ...(await orig<any>()), EDITION: 'cloud' }));
vi.mock('../HomePromoAdsEditor', () => ({ default: () => <div>Home promotional ads</div> }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: () => <svg data-testid="qr" /> }));

import { OrderCenterMobileSettings, type UnsavedGuard } from './OrderCenterMobileSettings';

const SETTINGS = { tenant_id: 't', is_enabled: true, minimum_order_amount: 500, delivery_fee: 100, free_delivery_above: null, estimated_delivery_minutes: 45, pending_reservation_ttl_minutes: 30, order_acceptance_start: '09:00', order_acceptance_end: '22:00', rider_assignment_mode: 'auto', signup_otp_enabled: false, twilio_account_sid: '', twilio_auth_token_set: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'alert').mockImplementation(() => {}); // useToast without a provider (the app has one)
  lockApi.getLock.mockResolvedValue({ locked: false });
  lockApi.lock.mockResolvedValue({ acquired: true, expiresAt: new Date(Date.now() + 90_000).toISOString() });
  mobile.getSettings.mockResolvedValue({ ...SETTINGS });
  mobile.getBranding.mockResolvedValue({ slug: 'karim', company_name: 'Karim Store', brand_color: '#123456', accent_color: '#654321' });
  mobile.getQRCode.mockResolvedValue({ slug: 'karim', url: 'https://shop.example/karim' });
  mobile.updateSettings.mockImplementation(async (d: any) => ({ ...SETTINGS, ...d }));
  mobile.updateBranding.mockResolvedValue({});
});

const renderIt = (guard: UnsavedGuard) => render(<MemoryRouter><OrderCenterMobileSettings guardRef={guard} /></MemoryRouter>);

describe('Order Center → Mobile settings', () => {
  it('is the Settings section: the owner saves with the shared footer; unsaved changes are reported', async () => {
    auth.user = { id: 'u1', role: 'admin', name: 'Owner', username: 'owner' };
    const guard: UnsavedGuard = { current: null };
    renderIt(guard);
    expect(screen.getByRole('link', { name: /Settings ›/ })).toHaveAttribute('href', '/settings/mobile');
    const fee = (await screen.findByLabelText('Delivery fee')) as HTMLInputElement;
    expect(guard.current?.()?.dirty).toBe(false);
    fireEvent.change(fee, { target: { value: '150' } });
    await waitFor(() => expect(guard.current?.()?.dirty).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mobile.updateSettings).toHaveBeenCalled());
    expect(mobile.updateSettings.mock.calls[0][0].delivery_fee).toBe(150);
    expect(screen.queryByText('Save Configuration')).toBeNull(); // the old panel's button
  });

  it('a cashier sees the values read-only, with no footer and no lock taken', async () => {
    auth.user = { id: 'u2', role: 'pos_cashier', name: 'Sara', username: 'sara' };
    renderIt({ current: null });
    const fee = (await screen.findByLabelText('Delivery fee')) as HTMLInputElement;
    expect(fee).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(lockApi.lock).not.toHaveBeenCalled();
  });
});
