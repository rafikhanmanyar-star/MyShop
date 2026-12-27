import React, { useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import HomePromoAdsEditor from '../../../components/shop/HomePromoAdsEditor';
import {uploadBrandImage,brandPreview} from '../../../services/hybridOrderCenter';
import { getFullImageUrl } from '../../../config/apiUrl';
import { shopApi } from '../../../services/shopApi';
import { Field } from '../SettingsKit';
import { DEFAULT_ACCENT, DEFAULT_PRIMARY, type MobileBrandingValue, type MobileCardProps } from './MobileFormTypes';

const primaryOf = (b: MobileBrandingValue) => b.primary_color || b.brand_color || DEFAULT_PRIMARY;
const accentOf = (b: MobileBrandingValue) => b.accent_color || DEFAULT_ACCENT;

function ColourField({
  id,
  label,
  value,
  readOnly,
  onPick,
  onType,
}: {
  id: string;
  label: string;
  value: string;
  readOnly: boolean;
  onPick: (v: string) => void;
  onType: (v: string) => void;
}) {
  return (
    <Field label={label} htmlFor={id}>
      <div className="flex items-center gap-2">
        <input
          type="color"
          className="size-9 shrink-0 cursor-pointer rounded-md border border-border-input bg-surface-1 p-0.5 disabled:cursor-not-allowed"
          value={value}
          disabled={readOnly}
          onChange={(e) => onPick(e.target.value)}
          aria-label={`${label} colour`}
        />
        <input id={id} type="text" className="input font-mono uppercase" value={value} disabled={readOnly} onChange={(e) => onType(e.target.value)} />
      </div>
    </Field>
  );
}

/** Brand identity: logo (uploaded as before through the image upload) and the two theme colours. */
export function MobileBrandIdentity({ branding, readOnly, onBranding, hybrid=false }: MobileCardProps&{hybrid?:boolean}) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const primary = primaryOf(branding);
  const accent = accentOf(branding);
  const fileName = (() => {
    if (!branding.logo_url) return 'No logo yet';
    const base = branding.logo_url.split('?')[0].split('/').pop();
    return base || 'logo.png';
  })();

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    try {
      const res = await (hybrid?uploadBrandImage(file):shopApi.uploadImage(file));
      onBranding({ logo_url: res.imageUrl });
    } catch {
      toast.error('Could not upload the logo.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <Card title="Brand identity" subtitle="Logo and colours of the mobile app">
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="Logo">
          <div className="flex items-center gap-3 rounded-md border border-dashed border-border-strong bg-surface-2 px-3 py-2.5">
            <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-surface-1 text-caption text-fg-subtle">
              {branding.logo_url ? <img src={getFullImageUrl(brandPreview(branding.logo_url))} alt="" className="size-full object-cover" /> : 'Logo'}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-fg">{fileName}</div>
              <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => void upload(e)} aria-label="Upload shop logo image file" />
            </div>
            <Button type="button" size="sm" variant="secondary" loading={uploading} disabled={readOnly} onClick={() => fileRef.current?.click()}>
              {branding.logo_url ? 'Replace' : 'Upload'}
            </Button>
          </div>
        </Field>
        <div className="grid grid-cols-2 gap-2.5">
          <ColourField
            id="mobile-primary"
            label="Primary"
            value={primary}
            readOnly={readOnly}
            onPick={(c) => onBranding({ primary_color: c, brand_color: c, secondary_color: branding.secondary_color || c })}
            onType={(c) => onBranding({ primary_color: c, brand_color: c })}
          />
          <ColourField id="mobile-accent" label="Accent" value={accent} readOnly={readOnly} onPick={(c) => onBranding({ accent_color: c })} onType={(c) => onBranding({ accent_color: c })} />
        </div>
      </div>
    </Card>
  );
}

/** Location: business address and optional map coordinates. */
export function MobileLocation({ branding, readOnly, onBranding }: MobileCardProps) {
  return (
    <Card title="Location" subtitle="Address shown in the app, and map coordinates if you have them">
      <div className="grid gap-3.5">
        <Field label="Business address" htmlFor="mobile-branding-address">
          <textarea
            id="mobile-branding-address"
            rows={2}
            className="input min-h-[2.5rem] resize-y"
            value={branding.address || ''}
            placeholder="Shop address"
            disabled={readOnly}
            onChange={(e) => onBranding({ address: e.target.value })}
          />
        </Field>
        <div className="grid grid-cols-2 gap-2.5">
          <Field label="Latitude (optional)" htmlFor="mobile-lat">
            <input
              id="mobile-lat"
              type="number"
              step="any"
              className="input font-mono tabular-nums"
              value={branding.lat ?? ''}
              disabled={readOnly}
              onChange={(e) => onBranding({ lat: e.target.value ? parseFloat(e.target.value) : null })}
            />
          </Field>
          <Field label="Longitude (optional)" htmlFor="mobile-lng">
            <input
              id="mobile-lng"
              type="number"
              step="any"
              className="input font-mono tabular-nums"
              value={branding.lng ?? ''}
              disabled={readOnly}
              onChange={(e) => onBranding({ lng: e.target.value ? parseFloat(e.target.value) : null })}
            />
          </Field>
        </div>
      </div>
    </Card>
  );
}

/** Rough picture of the app's home screen in the chosen colours (the app itself is always light). */
export function MobileLivePreview({ branding }: { branding: MobileBrandingValue }) {
  const primary = primaryOf(branding);
  const accent = accentOf(branding);
  return (
    <Card title="Preview" padding="sm" className="self-start min-[1101px]:sticky min-[1101px]:top-3">
      <div className="mx-auto flex min-h-[320px] w-[200px] flex-col overflow-hidden rounded-[1.5rem] border-[8px] border-fg/80 bg-white shadow-soft">
        <div className="flex shrink-0 items-center justify-center px-3 pb-4 pt-5" style={{ backgroundColor: primary }}>
          <div className="flex size-14 items-center justify-center overflow-hidden rounded-full bg-white shadow-soft">
            {branding.logo_url && <img src={getFullImageUrl(brandPreview(branding.logo_url))} alt="" className="size-full object-cover" />}
          </div>
        </div>
        <div className="flex flex-1 flex-col gap-2 bg-white px-3 pb-4 pt-3" aria-hidden>
          <div className="h-2 w-3/4 rounded-full bg-black/10" />
          <div className="h-2 w-1/2 rounded-full bg-black/5" />
          <div className="mt-1 grid gap-1.5">
            <div className="h-12 rounded-lg bg-black/5" />
            <div className="h-12 rounded-lg bg-black/5" />
          </div>
          <div className="mt-auto rounded-xl py-2.5 text-center text-xs font-bold text-white" style={{ backgroundColor: accent }}>
            Check Out
          </div>
        </div>
      </div>
    </Card>
  );
}

/** Home promotional ads (existing editor, unchanged; disabled as a whole for readers). */
export function MobilePromoAds({ branding, readOnly, onBranding, hybrid=false }: MobileCardProps&{hybrid?:boolean}) {
  return (
    <Card padding="none">
      <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
        <HomePromoAdsEditor hybrid={hybrid}
          variant="card"
          value={{ home_promo_slides: branding.home_promo_slides, home_promo_interval_seconds: branding.home_promo_interval_seconds }}
          onChange={(patch) => onBranding(patch)}
        />
      </fieldset>
    </Card>
  );
}
