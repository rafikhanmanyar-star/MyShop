import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const lockApi = vi.hoisted(() => ({ getLock: vi.fn(), lock: vi.fn(), releaseOnUnload: vi.fn() }));
const mobile = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getBranding: vi.fn(),
  updateBranding: vi.fn(),
  getQRCode: vi.fn(),
}));
const voice = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));
const ctx = vi.hoisted(() => ({ loadSettings: vi.fn(async () => {}), loadBranding: vi.fn(async () => {}) }));

vi.mock('../settingsApi', () => ({ settingsApi: lockApi }));
vi.mock('../../../services/mobileOrdersApi', () => ({ mobileOrdersApi: mobile }));
vi.mock('../../../services/voiceOrdersApi', () => ({ voiceOrdersApi: voice }));
vi.mock('../../../services/shopApi', () => ({ shopApi: { getBranches: vi.fn(async () => [{ id: 'b2', name: 'Gulberg', code: 'GB' }]), uploadImage: vi.fn() } }));
vi.mock('../../../context/MobileOrdersContext', () => ({ useMobileOrders: () => ctx }));
vi.mock('../../../components/shop/HomePromoAdsEditor', () => ({ default: () => <div>Home promotional ads</div> }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: () => <svg data-testid="qr" /> }));

import MobileSection from './MobileSection';
import VoiceSection from './VoiceSection';

const props = (canEdit = true) => ({ edition: 'cloud' as const, role: canEdit ? 'admin' : 'accountant', canEdit, label: 'Section', userName: 'Owner' });

const SETTINGS = {
  tenant_id: 't',
  is_enabled: true,
  minimum_order_amount: 500,
  delivery_fee: 100,
  free_delivery_above: null,
  estimated_delivery_minutes: 45,
  pending_reservation_ttl_minutes: 30,
  order_acceptance_start: '09:00',
  order_acceptance_end: '22:00',
  rider_assignment_mode: 'auto',
  signup_otp_enabled: false,
  twilio_account_sid: 'AC1',
  twilio_auth_token_set: true,
};
const BRANDING = { slug: 'karim', logo_url: null, company_name: 'Karim Store', brand_color: '#123456', accent_color: '#654321', address: 'Main road' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  lockApi.getLock.mockResolvedValue({ locked: false });
  lockApi.lock.mockResolvedValue({ acquired: true, expiresAt: new Date(Date.now() + 90_000).toISOString() });
  mobile.getSettings.mockResolvedValue({ ...SETTINGS });
  mobile.getBranding.mockResolvedValue({ ...BRANDING });
  mobile.getQRCode.mockResolvedValue({ slug: 'karim', url: 'https://shop.example/karim' });
  mobile.updateSettings.mockImplementation(async (d: any) => ({ ...SETTINGS, ...d }));
  mobile.updateBranding.mockResolvedValue({});
  voice.getSettings.mockResolvedValue({ is_enabled: false, max_recording_seconds: 60, max_upload_bytes: 10 * 1048576, transcription_enabled: false, transcription_provider: 'none', transcription_api_key_set: true });
  voice.updateSettings.mockImplementation(async (d: any) => ({ ...d, transcription_api_key: undefined }));
});

describe('Mobile app & branding section', () => {
  it('renders the cards, the shared footer and saves through the form with the old payloads', async () => {
    render(<MobileSection {...props()} />);
    const fee = (await screen.findByLabelText('Delivery fee')) as HTMLInputElement;
    expect(fee.value).toBe('100');
    for (const t of ['Shop access', 'Brand identity', 'Location', 'Fees & timing', 'Rider assignment']) expect(screen.getByText(t)).toBeInTheDocument();
    // Review E-3 (uat.27): in Cloud the SMS provider is set up by support and the shop link is permanent.
    expect(screen.queryByText('SMS code at sign-up (Twilio)')).toBeNull();
    expect(screen.getByTestId('mobile-sms-support')).toBeInTheDocument();
    expect(screen.getByLabelText('Shop URL')).toBeDisabled();
    expect(await screen.findByTestId('qr')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    fireEvent.change(fee, { target: { value: '150' } });
    await waitFor(() => expect(lockApi.lock).toHaveBeenCalledWith('mobile', 'acquire', 'Owner'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(save);

    await waitFor(() => expect(mobile.updateBranding).toHaveBeenCalled());
    const sent = mobile.updateSettings.mock.calls[0][0];
    expect(sent.delivery_fee).toBe(150);
    expect(sent.twilio_auth_token).toBeUndefined();
    expect('twilio_auth_token_set' in sent).toBe(false);
    expect(mobile.updateBranding.mock.calls[0][0]).toMatchObject({ home_promo_slides: [], address: 'Main road' });
    expect(mobile.updateBranding.mock.calls[0][0].branchId).toBeUndefined();
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull());
    expect(ctx.loadSettings).toHaveBeenCalled();
    expect(lockApi.lock).toHaveBeenCalledWith('mobile', 'release');
    expect(document.body.textContent).not.toMatch(/WP-[0-9]/);
  });

  it('discard puts the loaded values back; the branch cannot be switched over unsaved changes', async () => {
    render(<MobileSection {...props()} />);
    const min = (await screen.findByLabelText('Minimum order')) as HTMLInputElement;
    fireEvent.change(min, { target: { value: '900' } });
    expect(screen.getByLabelText('Branch (QR and orders)')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(min.value).toBe('500'));
    expect(screen.getByLabelText('Branch (QR and orders)')).toBeEnabled();
  });

  it('someone else editing: lock banner, and the change is undone', async () => {
    const holder = { userId: 'u2', userName: 'Sana', acquiredAt: new Date().toISOString(), expiresAt: new Date().toISOString() };
    lockApi.lock.mockRejectedValue({ status: 409, lockedBy: holder });
    render(<MobileSection {...props()} />);
    const fee = (await screen.findByLabelText('Delivery fee')) as HTMLInputElement;
    fireEvent.change(fee, { target: { value: '150' } });
    expect(await screen.findByText('Sana')).toBeInTheDocument();
    await waitFor(() => expect(fee.value).toBe('100'));
    expect(fee).toBeDisabled();
  });

  it('a reader sees the values without a footer and never locks', async () => {
    render(<MobileSection {...props(false)} />);
    expect(await screen.findByLabelText('Delivery fee')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(lockApi.getLock).not.toHaveBeenCalled();
  });
});

describe('Voice orders section', () => {
  it('saves through the shared footer; the API key is sent only when typed', async () => {
    render(<VoiceSection {...props()} />);
    const secs = (await screen.findByLabelText('Longest recording')) as HTMLInputElement;
    expect(secs.value).toBe('60');
    expect((screen.getByLabelText('Largest upload') as HTMLInputElement).value).toBe('10');
    fireEvent.click(screen.getByLabelText('Accept voice orders'));
    fireEvent.change(screen.getByLabelText('Largest upload'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(voice.updateSettings).toHaveBeenCalled());
    const sent = voice.updateSettings.mock.calls[0][0];
    expect(sent).toMatchObject({ is_enabled: true, max_upload_bytes: 20 * 1048576, max_recording_seconds: 60 });
    expect('transcription_api_key' in sent).toBe(false);
    expect(lockApi.lock).toHaveBeenCalledWith('voice', 'acquire', 'Owner');

    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(voice.updateSettings).toHaveBeenCalledTimes(2));
    expect(voice.updateSettings.mock.calls[1][0].transcription_api_key).toBe('sk-1');
  });

  it('a failed save keeps the changes and says so', async () => {
    const alert = vi.mocked(window.alert);
    voice.updateSettings.mockRejectedValue({ message: 'Server said no' });
    render(<VoiceSection {...props()} />);
    fireEvent.click(await screen.findByLabelText('Transcribe recordings automatically'));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Server said no'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });
});
