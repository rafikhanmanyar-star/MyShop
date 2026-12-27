import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import { Navigate, NavLink, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { EDITION } from '../../config/edition';
import { useToast } from '../../components/ui/Toast';
import { useConfirm } from '../../components/ui/ConfirmDialog';
import type { SettingsSectionId } from '../../shared/settingsAccess';
import { canEditSettingsSection, resolveSettingsSection, settingsNav, settingsPath, settingsSectionLabel } from './settingsSections';
import { SettingsFormRegistry, type ActiveFormHandle } from './SettingsKit';
import { routerPathOf, setLeaveGuard } from './leaveGuard';

export interface SectionProps {
  edition: typeof EDITION;
  role: string;
  canEdit: boolean;
  label: string;
  userName: string;
}

const SECTIONS: Record<SettingsSectionId, React.LazyExoticComponent<React.ComponentType<SectionProps>>> = {
  profile: lazy(() => import('./sections/ProfileSection')),
  users: lazy(() => import('./sections/UsersSection')),
  pos: lazy(() => import('./sections/PosReceiptsSection')),
  printers: lazy(() => import('./sections/PrintersSection')),
  terminals: lazy(() => import('./sections/TerminalsSection')),
  backup: lazy(() => import('./sections/BackupSection')),
  accounting: lazy(() => import('./sections/AccountingSection')),
  data: lazy(() => import('./sections/DataSection')),
  mobile: lazy(() => import('./sections/MobileSection')),
  delivery: lazy(() => import('./sections/DeliverySection')),
  voice: lazy(() => import('./sections/VoiceSection')),
  about: lazy(() => import('./sections/AboutSection')),
};

/**
 * Settings (WP-10): one layout, sections filtered by edition and role (prototype `.settings`:
 * 220 px nav on the surface colour, pane on the page background). Routes: /settings/:section.
 */
export default function SettingsLayout() {
  const { section: requested } = useParams<{ section?: string }>();
  const { user } = useAuth();
  const role = user?.role ?? 'pos_cashier';
  const edition = EDITION;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const confirm = useConfirm();
  const groups = useMemo(() => settingsNav(edition, role), [edition, role]);
  const { section, redirected } = resolveSettingsSection(requested, edition, role);
  const formRef = useRef<ActiveFormHandle | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);

  const register = useCallback((h: ActiveFormHandle | null) => {
    formRef.current = h;
  }, []);

  useEffect(() => {
    if (redirected) toast.info('That settings section is not available here.');
  }, [redirected, requested, toast]);

  // Focus the section heading on section change (keyboard and screen-reader users).
  useEffect(() => {
    const t = window.setTimeout(() => paneRef.current?.querySelector<HTMLElement>('[data-settings-heading]')?.focus({ preventScroll: true }), 120);
    return () => window.clearTimeout(t);
  }, [section]);

  const askLeave = useCallback(async () => {
    const f = formRef.current;
    if (!f?.dirty) return true;
    const ok = await confirm({
      title: 'Leave without saving?',
      body: 'Your changes in this section will be lost.',
      confirmLabel: 'Leave',
      cancelLabel: 'Keep editing',
      tone: 'danger',
    });
    if (ok) f.discard();
    return ok;
  }, [confirm]);

  // Programmatic navigation (palette, shortcuts) asks first.
  useEffect(() => setLeaveGuard(askLeave), [askLeave]);

  // Link clicks anywhere (sidebar, settings nav, status bar) while the section has unsaved changes.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (!formRef.current?.dirty || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a) return;
      const to = routerPathOf(a);
      if (!to || to === pathname) return;
      e.preventDefault();
      e.stopPropagation();
      void askLeave().then((ok) => ok && navigate(to));
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [askLeave, navigate, pathname]);

  // Closing the window with unsaved changes.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!formRef.current?.dirty) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Ctrl+S saves the open section.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        const f = formRef.current;
        if (!f) return;
        e.preventDefault();
        if (f.dirty && !f.saving) void f.submit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onNavKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const links = Array.from(navRef.current?.querySelectorAll<HTMLAnchorElement>('a') ?? []);
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (i < 0) return;
    e.preventDefault();
    links[(i + (e.key === 'ArrowDown' ? 1 : links.length - 1)) % links.length]?.focus();
  };

  if (requested !== section) return <Navigate to={settingsPath(section)} replace />;

  const Section = SECTIONS[section];
  const label = settingsSectionLabel(edition, section, role);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 min-[901px]:grid-cols-[220px_minmax(0,1fr)]">
      <nav
        ref={navRef}
        aria-label="Settings sections"
        onKeyDown={onNavKeyDown}
        className="hidden overflow-auto border-r border-border bg-surface-1 px-2 py-2.5 min-[901px]:block"
      >
        {groups.map((g) => (
          <div key={g.label}>
            <div className="px-2.5 pb-1 pt-3 text-micro uppercase tracking-[0.08em] text-fg-subtle">{g.label}</div>
            <ul>
              {g.items.map((it) => (
                <li key={it.id}>
                  <NavLink
                    to={settingsPath(it.id)}
                    aria-current={it.id === section ? 'page' : undefined}
                    className={`block rounded-md px-2.5 py-2 text-ui outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                      it.id === section ? 'bg-brand-soft font-semibold text-brand' : 'text-fg hover:bg-surface-2'
                    } ${it.unavailableUntil ? 'text-fg-muted' : ''}`}
                    title={it.unavailableUntil ? 'Not available yet' : undefined}
                  >
                    {it.label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div ref={paneRef} className="min-h-0 overflow-auto px-4 pb-4 pt-4">
        {/* Narrow screens (Cloud phone): the nav becomes a select above the pane. */}
        <div className="mb-3 min-[901px]:hidden">
          <label htmlFor="settings-section-select" className="sr-only">
            Settings section
          </label>
          <select
            id="settings-section-select"
            className="input"
            value={section}
            onChange={(e) => {
              const to = settingsPath(e.target.value as SettingsSectionId);
              void askLeave().then((ok) => ok && navigate(to));
            }}
          >
            {groups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.items.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        <SettingsFormRegistry.Provider value={register}>
          <Suspense fallback={<div className="py-8 text-sm text-fg-subtle">Loading…</div>}>
            <Section
              key={section}
              edition={edition}
              role={role}
              canEdit={canEditSettingsSection(section, edition, role)}
              label={label}
              userName={user?.name || user?.username || 'User'}
            />
          </Suspense>
        </SettingsFormRegistry.Provider>
      </div>
    </div>
  );
}
