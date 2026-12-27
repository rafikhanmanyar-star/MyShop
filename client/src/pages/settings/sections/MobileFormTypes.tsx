import type { MobileOrderingSettings, ShopBranding } from '../../../services/mobileOrdersApi';
import { clampHomePromoIntervalSeconds } from '../../../utils/homePromoLinks';

/** Form value of the Mobile app & branding section: ordering settings, branding of the chosen branch, a new Twilio token. */
export type MobileSettingsValue = Partial<MobileOrderingSettings> & Record<string, any>;
export type MobileBrandingValue = Partial<ShopBranding> & Record<string, any>;

export interface MobileForm {
  settings: MobileSettingsValue;
  branding: MobileBrandingValue;
  /** A newly typed Twilio auth token; empty keeps the stored one. */
  authDraft: string;
}

/**
 * Colour pickers need a value; these are the mobile app's own defaults when the shop has not chosen
 * colours yet (data, not styling of this screen).
 */
export const DEFAULT_PRIMARY = '#004494';
export const DEFAULT_ACCENT = '#FF8C00';

/** Same normalisation as the old panel: promo slides always an array, interval clamped. */
export function normalizeBranding<T extends Record<string, unknown>>(b: T): T {
  const slides = (b as { home_promo_slides?: unknown }).home_promo_slides;
  return {
    ...b,
    home_promo_slides: Array.isArray(slides) ? slides : [],
    home_promo_interval_seconds: clampHomePromoIntervalSeconds((b as { home_promo_interval_seconds?: unknown }).home_promo_interval_seconds),
  };
}

export interface MobileCardProps {
  branding: MobileBrandingValue;
  readOnly: boolean;
  onBranding: (patch: Partial<MobileBrandingValue>) => void;
}

export interface MobileSettingsCardProps {
  settings: MobileSettingsValue;
  readOnly: boolean;
  onSettings: (patch: Partial<MobileSettingsValue>) => void;
}
