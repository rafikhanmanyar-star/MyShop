import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '../../../components/ui/Toast';
import { useMobileOrders } from '../../../context/MobileOrdersContext';
import { mobileOrdersApi } from '../../../services/mobileOrdersApi';
import { shopApi } from '../../../services/shopApi';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { CheckRow, LoadState, LockBanner, SectionHeading, SettingsFooter, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import MobileShopAccess, { type BranchOption, type QrState } from './MobileShopAccess';
import { MobileBrandIdentity, MobileLivePreview, MobileLocation, MobilePromoAds } from './MobileBrandCards';
import { MobileFeesTiming, MobileRiderAssignment, MobileSmsVerification } from './MobileOrderingCards';
import { normalizeBranding, type MobileForm } from './MobileFormTypes';

/**
 * Mobile app & branding (Cloud; prototype placeholder `s-cloud-admin-06`). Extracted from the old
 * MobileSettingsPanel inside MobileOrdersPage (WP-10b): shop access (QR, branch, shop URL), brand
 * identity, location, home ads, ordering rules and SMS verification. Same GET/PUT calls and payloads
 * as before (`/shop/mobile-orders/settings`, `/shop/mobile-orders/branding`); now saved with the
 * shared Save changes / Discard footer under the per-section edit lock. Owner edits; others read.
 */
import {staffOperation,cacheBrandPreviews} from '../../../services/hybridOrderCenter';
import { isCloud } from '../../../config/edition';
export default function MobileSection({ canEdit, label, userName,hybrid=false }: SectionProps&{hybrid?:boolean}) {
  const toast = useToast();
  const mobile=useMobileOrders();const loadSettings=mobile?.loadSettings,loadBranding=mobile?.loadBranding;
  const lock = useSectionLock('mobile', canEdit, userName);
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [branchId, setBranchId] = useState('');
  const [qr, setQr] = useState<QrState>('loading');
  const branchRef = useRef(branchId);
  branchRef.current = branchId;

  const loadQr = useCallback((id: string) => {
    setQr((q) => (q === 'error' ? 'loading' : q));
    mobileOrdersApi
      .getQRCode(id || undefined)
      .then((d) => setQr({ slug: d.slug, url: d.url }))
      .catch(() => setQr('error'));
  }, []);

  const load = useCallback(async (): Promise<MobileForm> => {
    if(hybrid){
      const {settings,branding}=await staffOperation('settings');
      await cacheBrandPreviews(branding);
      return {settings,branding:normalizeBranding(branding),authDraft:''};
    }
    const [settings, branding] = await Promise.all([mobileOrdersApi.getSettings(), mobileOrdersApi.getBranding(branchRef.current || undefined)]);
    return { settings: { ...settings }, branding: normalizeBranding({ ...branding }), authDraft: '' };
  }, []);

  const save = useCallback(
    async (next: MobileForm): Promise<MobileForm> => {
      const payload: Record<string, unknown> = { ...next.settings };
      delete payload.twilio_auth_token_set;
      if (next.authDraft.trim()) payload.twilio_auth_token = next.authDraft.trim();
      if(hybrid){
        const {settings,branding}=await staffOperation('save',{settings:payload,branding:next.branding});
        return {settings,branding:normalizeBranding(branding),authDraft:''};
      }
      const updated = await mobileOrdersApi.updateSettings(payload);
      const brandingPayload: Record<string, unknown> = { ...next.branding };
      if (branchRef.current) brandingPayload.branchId = branchRef.current;
      await mobileOrdersApi.updateBranding(brandingPayload);
      // Keep the rest of the app (Order Center, header) on the saved values.
      void loadSettings();
      void loadBranding();
      loadQr(branchRef.current);
      return { settings: updated ? { ...updated } : next.settings, branding: next.branding, authDraft: '' };
    },
    [loadSettings, loadBranding, loadQr]
  );

  const form = useSettingsForm<MobileForm>({
    load,
    save,
    lock,
    canEdit,
    onSaved: () => toast.success('Saved'),
    onError: (m) => toast.error(m),
  });
  useRegisterSettingsForm(form);
  const v = form.value;
  const ro = !form.editable;

  useEffect(() => {
    if(hybrid)return;
    shopApi
      .getBranches()
      .then((list: any[]) => setBranches(list.map((b: any) => ({ id: b.id, name: b.name, code: b.code }))))
      .catch(() => {});
  }, []);

  // A different branch has its own branding, shop URL and QR code.
  const firstBranch = useRef(true);
  useEffect(() => {
    if(hybrid)return;
    loadQr(branchId);
    if (firstBranch.current) {
      firstBranch.current = false;
      return;
    }
    void form.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId]);

  const setSettings = (patch: Partial<MobileForm['settings']>) => form.update((p) => ({ ...p, settings: { ...p.settings, ...patch } }));
  const setBranding = (patch: Partial<MobileForm['branding']>) => form.update((p) => ({ ...p, branding: { ...p.branding, ...patch } }));

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <LoadState form={form} />
      {v && (
        <div className="grid max-w-[1100px] gap-3.5">
          <div className="max-w-[820px]">
            <CheckRow checked={!!v.settings.is_enabled} disabled={ro} onChange={(val) => setSettings({ is_enabled: val })}>
              Accept orders from the mobile app
            </CheckRow>
          </div>
          <div className="grid grid-cols-1 gap-3.5 min-[1101px]:grid-cols-[minmax(0,1fr)_240px]">
            <div className="grid min-w-0 content-start gap-3.5">
              {!hybrid&&<MobileShopAccess
                branding={v.branding}
                qr={qr}
                branches={branches}
                branchId={branchId}
                branchLocked={form.dirty}
                readOnly={ro}
                onBranch={setBranchId}
                onBranding={setBranding}
                onRetryQr={() => loadQr(branchId)}
                slugLocked={isCloud()}
              />}
              <MobileBrandIdentity hybrid={hybrid} branding={v.branding} readOnly={ro} onBranding={setBranding} />
              <MobileLocation branding={v.branding} readOnly={ro} onBranding={setBranding} />
            </div>
            <MobileLivePreview branding={v.branding} />
          </div>
          <MobilePromoAds hybrid={hybrid} branding={v.branding} readOnly={ro} onBranding={setBranding} />
          <div className="grid grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
            <MobileFeesTiming hybrid={hybrid} settings={v.settings} readOnly={ro} onSettings={setSettings} />
            {!hybrid&&<MobileRiderAssignment settings={v.settings} readOnly={ro} onSettings={setSettings} />}
          </div>
          {/* Review E-3: in Cloud the SMS provider and sign-up verification are set up by MyShop support (the server keeps them). */}
          {!hybrid&&isCloud()&&<p className="text-caption text-fg-subtle" data-testid="mobile-sms-support">SMS verification for customer sign-up is set up by MyShop support.</p>}
          {!hybrid&&!isCloud()&&<MobileSmsVerification
            settings={v.settings}
            authDraft={v.authDraft}
            readOnly={ro}
            onSettings={setSettings}
            onAuthDraft={(authDraft) => form.update((p) => ({ ...p, authDraft }))}
          />}
        </div>
      )}
      {v && canEdit && <SettingsFooter form={form} extra={branchId ? 'Branding and shop URL are saved for the chosen branch.' : undefined} />}
    </div>
  );
}
