/**
 * Order Center → "Mobile settings": the same Settings › Mobile app & branding section (one implementation, the same
 * edit rule, edit lock and Save changes / Discard footer), shown inside the ops slide-over. The old
 * MobileSettingsPanel copy is no longer shown here. `guardRef` lets the slide-over ask before closing or switching tab
 * while the section has unsaved changes.
 */
import React, { useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../../context/AuthContext';
import { EDITION } from '../../../config/edition';
import MobileSection from '../../../pages/settings/sections/MobileSection';
import { SettingsFormRegistry, type ActiveFormHandle } from '../../../pages/settings/SettingsKit';
import { canEditSettingsSection, settingsSectionLabel } from '../../../pages/settings/settingsSections';

export type UnsavedGuard = React.MutableRefObject<(() => ActiveFormHandle | null) | null>;

export function OrderCenterMobileSettings({ guardRef,hybrid=false }: { guardRef: UnsavedGuard;hybrid?:boolean }) {
  const { user } = useAuth();
  const role = user?.role ?? '';
  const form = useRef<ActiveFormHandle | null>(null);
  const register = useCallback((h: ActiveFormHandle | null) => {
    form.current = h;
  }, []);
  guardRef.current = () => form.current;
  return (
    <div className="space-y-3" data-testid="order-center-mobile-settings">
      {!hybrid&&<p className="text-sm text-fg-muted">
        The same settings as <Link to="/settings/mobile" className="font-semibold text-brand hover:underline">Settings › {settingsSectionLabel(EDITION, 'mobile', role)}</Link>.
      </p>}
      <SettingsFormRegistry.Provider value={register}>
        <MobileSection hybrid={hybrid}
          edition={EDITION}
          role={role}
          canEdit={hybrid?role==='admin':canEditSettingsSection('mobile', EDITION, role)}
          label={hybrid?'Mobile settings':settingsSectionLabel(EDITION, 'mobile', role)}
          userName={user?.name || user?.username || 'User'}
        />
      </SettingsFormRegistry.Provider>
    </div>
  );
}
