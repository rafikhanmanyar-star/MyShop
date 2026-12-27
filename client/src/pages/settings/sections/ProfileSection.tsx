import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import { useToast } from '../../../components/ui/Toast';
import { shopApi } from '../../../services/shopApi';
import { getFullImageUrl } from '../../../config/apiUrl';
import { useShopTimezone } from '../../../context/ShopTimezoneContext';
import { formatTimezoneLabel, getIanaTimezones, groupIanaTimezones } from '../../../constants/ianaTimezones';
import { profileApi, type ShopProfile } from '../settingsApi';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { Field, LoadState, LockBanner, SectionHeading, SettingsFooter, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';

type Profile = ShopProfile;

/**
 * Shop / Store profile (prototype `s-*-01-profile`). One place for the shop identity: the tenant
 * row, the receipt header and the currency are saved in one server transaction (PUT
 * /shop/settings/profile), so a failure leaves nothing half-saved and the edits stay for a retry.
 * Timezone moves here from the old Regional tab; currency is new (display only).
 */
export default function ProfileSection({ canEdit, label, userName, edition }: SectionProps) {
  const toast = useToast();
  const { refresh: refreshTimezone } = useShopTimezone();
  const lock = useSectionLock('profile', canEdit, userName);
  const logoFile = useRef<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const zones = useMemo(() => groupIanaTimezones(getIanaTimezones()), []);

  // A logo uploaded for a save that then failed is reused on retry instead of uploading again.
  const uploaded = useRef<{ blob: string; url: string } | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);

  const load = useCallback(async (): Promise<Profile> => {
    logoFile.current = null;
    uploaded.current = null;
    return profileApi.get();
  }, []);

  const save = useCallback(
    async (next: Profile, prev: Profile) => {
      setFieldError(null);
      let logoUrl = next.logoUrl;
      if (logoUrl.startsWith('blob:')) {
        if (uploaded.current?.blob === logoUrl) logoUrl = uploaded.current.url;
        else if (logoFile.current) {
          const url = (await shopApi.uploadImage(logoFile.current)).imageUrl;
          uploaded.current = { blob: logoUrl, url };
          logoUrl = url;
        }
      }
      try {
        // One transaction on the server: either every field below is saved or none is.
        const stored = await profileApi.save({ ...next, logoUrl });
        logoFile.current = null;
        uploaded.current = null;
        if (stored.timezone !== prev.timezone) await refreshTimezone();
        return stored;
      } catch (e: any) {
        if (e?.field) setFieldError({ field: e.field, message: e.message });
        throw {
          message: `Nothing was saved: ${e?.message || 'the server did not accept the changes'}. Your changes are still here; press Save changes to try again.`,
        };
      }
    },
    [refreshTimezone]
  );

  const form = useSettingsForm<Profile>({
    load,
    save,
    lock,
    canEdit,
    validate: (v) => {
      const bad = !v.name.trim()
        ? { field: 'name', message: 'Shop name is required' }
        : !/^[A-Za-z]{3}$/.test(v.currency.trim())
          ? { field: 'currency', message: 'Currency must be a three-letter code such as PKR' }
          : null;
      setFieldError(bad);
      return bad?.message ?? null;
    },
    onSaved: () => toast.success('Saved'),
    onError: (m) => toast.error(m),
  });
  useRegisterSettingsForm(form);
  // Discard or a successful save clears any field error.
  useEffect(() => {
    if (!form.dirty) setFieldError(null);
  }, [form.dirty]);
  const v = form.value;
  const ro = !form.editable;

  const onPickLogo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return toast.error('Choose an image file (PNG, JPEG, WebP or GIF).');
    if (file.size > 2 * 1024 * 1024) return toast.error('The logo must be 2 MB or smaller.');
    logoFile.current = file;
    form.update({ logoUrl: URL.createObjectURL(file) });
  };

  const logoSrc = v?.logoUrl ? (v.logoUrl.startsWith('blob:') ? v.logoUrl : getFullImageUrl(v.logoUrl) || v.logoUrl) : null;
  const nameLabel = edition === 'cloud' ? 'Store name' : 'Shop name';

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <LoadState form={form} />
      {v && (
        <div className="grid max-w-[720px] grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
          <Field label={nameLabel} htmlFor="profile-name" error={fieldError?.field === 'name' ? fieldError.message : null} className="min-[901px]:col-span-2">
            <input id="profile-name" className="input" value={v.name} disabled={ro} onChange={(e) => form.update({ name: e.target.value })} />
          </Field>
          <Field label="Phone" htmlFor="profile-phone" error={fieldError?.field === 'phone' ? fieldError.message : null}>
            <input id="profile-phone" className="input" inputMode="tel" value={v.phone} disabled={ro} onChange={(e) => form.update({ phone: e.target.value })} />
          </Field>
          <Field label="Currency" htmlFor="profile-currency" error={fieldError?.field === 'currency' ? fieldError.message : null}>
            <input
              id="profile-currency"
              className="input uppercase"
              maxLength={3}
              value={v.currency}
              disabled={ro}
              onChange={(e) => form.update({ currency: e.target.value.toUpperCase() })}
            />
          </Field>
          <Field label="Address" htmlFor="profile-address" error={fieldError?.field === 'address' ? fieldError.message : null} className="min-[901px]:col-span-2">
            <input id="profile-address" className="input" value={v.address} disabled={ro} onChange={(e) => form.update({ address: e.target.value })} />
          </Field>
          <Field label="NTN / STRN" htmlFor="profile-ntn" error={fieldError?.field === 'taxId' ? fieldError.message : null}>
            <input id="profile-ntn" className="input" value={v.taxId} disabled={ro} onChange={(e) => form.update({ taxId: e.target.value })} />
          </Field>
          <Field label="Logo" htmlFor="profile-logo" error={fieldError?.field === 'logoUrl' ? fieldError.message : null}>
            <div className="flex items-center gap-2">
              {logoSrc && <img src={logoSrc} alt="Shop logo" className="size-10 shrink-0 rounded-sm border border-border object-contain" />}
              <input ref={fileInput} id="profile-logo" type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" onChange={onPickLogo} disabled={ro} />
              <Button type="button" variant="secondary" className="flex-1" disabled={ro} onClick={() => fileInput.current?.click()}>
                Upload…
              </Button>
              {v.logoUrl && (
                <Button type="button" variant="ghost" disabled={ro} onClick={() => form.update({ logoUrl: '' })}>
                  Remove
                </Button>
              )}
            </div>
          </Field>
          <Field label="Timezone" htmlFor="profile-timezone" error={fieldError?.field === 'timezone' ? fieldError.message : null} className="min-[901px]:col-span-2" hint="Used for the business day, reports and receipts.">
            <select id="profile-timezone" className="input" value={v.timezone} disabled={ro} onChange={(e) => form.update({ timezone: e.target.value })}>
              {zones.map((g) => (
                <optgroup key={g.region} label={g.region}>
                  {g.zones.map((z) => (
                    <option key={z} value={z}>
                      {formatTimezoneLabel(z)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
        </div>
      )}
      {v && canEdit && <SettingsFooter form={form} />}
    </div>
  );
}
