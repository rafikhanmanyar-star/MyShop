import React, { useCallback, useEffect, useMemo, useState } from 'react';
import MaintenanceOverlay from './MaintenanceOverlay';
import ApiProblemBanner from './ApiProblemBanner';
import { useLocation, useNavigate } from 'react-router-dom';
import {apiClient} from '../../services/apiClient';
import { EDITION, getSetupStatus, hasFeature, isOffline, MODE } from '../../config/edition';
import { useAuth } from '../../context/AuthContext';
import { useConnectivity } from '../../context/ConnectivityContext';
import OfflineBanner from '../OfflineBanner';
import Sidebar from './Sidebar';
import TopBar, { SectionTabs } from './TopBar';
import StatusBar, { connectionLabel } from './StatusBar';
import CommandPalette from './CommandPalette';
import ShortcutsDialog from './ShortcutsDialog';
import LegacyRefusalsNotice from '../corrections/LegacyRefusalsNotice';
import { useShell } from './ShellContext';
import { navFor, titleForPath } from './navConfig';
import { buildCommands, settingsCommands } from './commands';
import { confirmLeave } from '../../pages/settings/leaveGuard';
import { useSidebarState } from './useSidebarState';
import { unreachableText, useReachability } from './reachability';
import { useGlobalShortcuts } from './useGlobalShortcuts';
import { PageTitleProvider } from './pageTitle';

/** Prototype v11 `.banner` (WP-06): red while the MyShop service is unreachable, green for 3 s when it is back. */
function ServerDownBanner({ nextCheckAt, onRetry }: { nextCheckAt: number; onRetry: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const seconds = Math.max(0, Math.ceil((nextCheckAt - now) / 1000));
  return (
    <div role="alert" className="flex shrink-0 items-center gap-3 bg-danger px-4 py-2 text-sm text-white dark:text-bg">
      <span>
        ⚠ {unreachableText(MODE)} Nothing can be saved until it answers. Retrying in {seconds} s…
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="ml-auto rounded-[6px] border border-white/40 bg-white/20 px-2.5 py-1 text-xs dark:border-black/30 dark:bg-black/10"
      >
        Retry now
      </button>
    </div>
  );
}

/**
 * Desktop app frame — prototype v11 `.shell`: full-height sidebar | main column (banner · top bar ·
 * content · status bar), plus the command palette and shortcuts dialog. POS: sidebar collapses,
 * no top bar, content without padding. The cloud phone layout (< 768 px) does not use this frame.
 */
export interface AppShellProps {
  children: React.ReactNode;
  /** POS full-screen mode (fired by the POS page): hides sidebar and top bar. */
  posFullScreen: boolean;
  hideTopBar: boolean;
  /** Pages that manage their own scrolling (Order Center, dashboard) pass 'overflow-y-hidden'. */
  scrollClassName: string;
}

export default function AppShell({ children, posFullScreen, hideTopBar, scrollClassName }: AppShellProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const connectivity = useConnectivity();
  const shell = useShell();
  const isPos = pathname === '/pos';
  // Settings is edge to edge like the prototype's `.content.tight` (its nav and pane scroll themselves).
  const isTight = isPos || pathname === '/settings' || pathname.startsWith('/settings/');

  const sections = useMemo(() => navFor(EDITION, user?.role, hasFeature), [user?.role]);
  const commands = useMemo(
    () => [...buildCommands(sections, user?.role, hasFeature), ...settingsCommands(EDITION, user?.role)],
    [sections, user?.role]
  );
  const { collapsed, toggle } = useSidebarState(pathname, user?.id);
  const reach = useReachability();
  const health = reach.state === 'connected' ? 'ok' : reach.state === 'unknown' ? 'unknown' : 'down';
  const retry = reach.recheck;
  const nextCheckAt = reach.nextCheckAt;
  const connection = connectionLabel(EDITION, health, connectivity.status !== 'offline', connectivity.pendingSyncCount);
  const canUsePos = user?.role === 'admin' || user?.role === 'pos_cashier';

  useGlobalShortcuts({
    enabled: true,
    isBlocked: shell.isBlocked,
    isPos,
    onPalette: useCallback(() => shell.setPaletteOpen(true), [shell]),
    onShortcuts: useCallback(() => shell.setShortcutsOpen(true), [shell]),
    onGoToPos: canUsePos ? () => void confirmLeave().then((ok) => ok && navigate('/pos')) : undefined,
    onToggleSidebar: posFullScreen ? undefined : toggle,
  });

  const [pending,notify]=useState(0);
  useEffect(()=>{
    notify(0);
    if(!getSetupStatus()?.hybridOrders||!user||!['admin','pos_cashier'].includes(user.role)||pathname==='/order-center')return;
    let live=true,timer:number;
    const check=async()=>{
      try{
        const result=await apiClient.get<{pending:number}>('/shop/hybrid-orders?count=1');
        if(live)notify(result.pending);
      }catch{if(live)notify(0)}
      finally{if(live)timer=window.setTimeout(check,8000)}
    };
    check();
    return ()=>{live=false;clearTimeout(timer)};
  },[user?.id,user?.role,pathname]);

  const serverDown = isOffline() && reach.state === 'unreachable';

  return (
    <PageTitleProvider>
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[10002] focus:rounded-md focus:bg-surface-1 focus:px-3 focus:py-2 focus:text-sm focus:shadow-soft">
        Skip to content
      </a>
      <div className="flex min-h-0 flex-1">
        {!posFullScreen && <Sidebar sections={sections} collapsed={collapsed} onToggle={toggle} />}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
          {serverDown && <ServerDownBanner nextCheckAt={nextCheckAt} onRetry={() => void retry()} />}
          <ApiProblemBanner />
          {pending>0&&<div role="status" className="bg-primary text-primary-foreground text-center p-2">
            <button type="button" onClick={()=>void confirmLeave().then(ok=>ok&&navigate('/order-center'))}>
              {pending} online {pending===1?'order needs':'orders need'} attention · Open Order Center
            </button>
          </div>}
          {isOffline() && reach.justReconnected && (
            <div role="status" className="shrink-0 bg-success px-4 py-2 text-sm text-white dark:text-bg">✓ Reconnected. Everything is up to date again.</div>
          )}
          {hasFeature('offlineSaleQueue') && <OfflineBanner />}
          {!hideTopBar && <TopBar title={titleForPath(pathname, sections)} />}
          <main
            id="main-content"
            tabIndex={-1}
            className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden outline-none ${scrollClassName} ${isTight ? '' : 'px-5 pb-5 pt-1.5'}`}
          >
            {!hideTopBar && <SectionTabs />}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
          </main>
          <StatusBar connection={connection} onShortcuts={() => shell.setShortcutsOpen(true)} />
        </div>
      </div>
      <CommandPalette open={shell.paletteOpen} onClose={() => shell.setPaletteOpen(false)} commands={commands} userId={user?.id} />
      <ShortcutsDialog open={shell.shortcutsOpen} onClose={() => shell.setShortcutsOpen(false)} />
      <LegacyRefusalsNotice />
      {isOffline() && <MaintenanceOverlay />}
    </PageTitleProvider>
  );
}
