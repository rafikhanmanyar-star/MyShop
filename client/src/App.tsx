import React, { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import { installElectronFocusRecovery } from './utils/electronFocusRecovery';
import { Routes, Route, Navigate, useNavigate, useLocation, useParams } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import { AppProvider } from './context/AppContext';
import { ShiftsProvider } from './context/ShiftsContext';
import LoginPage from './pages/LoginPage';
import FirstRunWizard from './pages/setup/FirstRunWizard';
import RegisterPage from './pages/RegisterPage';
import DashboardPage from './pages/DashboardPage';
import MobileOverviewPage from './pages/MobileOverviewPage';
import { BranchProvider } from './context/BranchContext';
import { ShopTimezoneProvider } from './context/ShopTimezoneContext';
import { ConnectivityProvider } from './context/ConnectivityContext';
import { InventoryProvider } from './context/InventoryContext';
import { LoyaltyProvider } from './context/LoyaltyContext';
import { POSProvider } from './context/POSContext';
import { MobileOrdersProvider } from './context/MobileOrdersContext';
import { VoiceOrdersProvider } from './context/VoiceOrdersContext';
import { SyncOnOnline } from './components/SyncOnOnline';
import OfflineBanner from './components/OfflineBanner';
import { AppHeaderToolbar } from './components/AppHeader';
import AppShell from './components/shell/AppShell';
import { ReachabilityProvider } from './components/shell/reachability';
import { ShellProvider } from './components/shell/ShellContext';
import { ToastProvider } from './components/ui/Toast';
import { ConfirmProvider } from './components/ui/ConfirmDialog';
import { InventoryPageHeaderProvider } from './context/InventoryPageHeaderContext';
import { ProcurementPageHeaderProvider } from './context/ProcurementPageHeaderContext';
import { useAutoLogout } from './hooks/useAutoLogout';
import { useIsMobile } from './hooks/useIsMobile';
import MobileBottomNav from './components/mobile/MobileBottomNav';
import PWAInstallPrompt from './components/pwa/PWAInstallPrompt';
import PWAReloadPrompt from './components/pwa/PWAReloadPrompt';
import { installDebugObservers } from './utils/perfTrace';
import RestoreFailureNotice from './components/shell/RestoreFailureNotice';
import RestoreIncompleteBanner from './components/shell/RestoreIncompleteBanner';
import { forgetListRestore, listRestoreMark } from './services/fullBackup';
import { IS_STANDALONE, MODE, getSetupStatus, hasFeature } from './config/edition';

const POSSalesPage = lazy(() => import('./components/shop/POSSalesPage'));
const InventoryPage = lazy(() => import('./components/shop/InventoryPage'));
const ProcurementPage = lazy(() => import('./components/shop/ProcurementPage'));
const LoyaltyPage = lazy(() => import('./components/shop/LoyaltyPage'));
const MultiStorePage = lazy(() => import('./components/shop/MultiStorePage'));
const BIDashboardsPage = lazy(() => import('./components/shop/BIDashboardsPage'));
const AccountingPage = lazy(() => import('./components/shop/AccountingPage'));
const SourceView = lazy(() => import('./components/corrections/SourceView'));
const DailyReportPage = lazy(() => import('./components/shop/accounting/DailyReportPage'));
const ExpensePage = lazy(() => import('./components/shop/expenses/ExpensePage'));
const OrderCenterPage = lazy(() => import('./components/shop/OrderCenterPage'));
const MobileOrdersPage = lazy(() => import('./components/shop/MobileOrdersPage'));
const VoiceOrdersPage = lazy(() => import('./components/shop/VoiceOrdersPage'));
const OffersPage = lazy(() => import('./components/shop/OffersPage'));
const RecipesListPage = lazy(() => import('./components/shop/recipes/RecipesListPage'));
const RecipeEditPage = lazy(() => import('./components/shop/recipes/RecipeEditPage'));
const ForecastPage = lazy(() => import('./components/shop/ForecastPage'));
const ReportsPage = lazy(() => import('./app/dashboard/reports/page'));
const CashierDashboardPage = lazy(() => import('./components/shop/cashier/CashierDashboardPage'));
const ShiftsAdminPage = lazy(() => import('./components/shop/cashier/ShiftsAdminPage'));
const DaySummaryPage = lazy(() => import('./components/shop/day/DaySummaryPage'));
const KhataPage = lazy(() => import('./components/shop/khata/KhataPage'));
const SalesReturnListPage = lazy(() => import('./components/shop/salesReturns/SalesReturnListPage'));
const SalesAndReturnsPage = lazy(() => import('./components/shop/salesReturns/SalesAndReturnsPage'));
const SalesReturnCreatePage = lazy(() => import('./components/shop/salesReturns/SalesReturnCreatePage'));
const SalesReturnDetailPage = lazy(() => import('./components/shop/salesReturns/SalesReturnDetailPage'));
const ShopRealtimeBridge = lazy(() => import('./components/shop/ShopRealtimeBridge'));
const SettingsLayout = lazy(() => import('./pages/settings/SettingsLayout'));
const CustomerFeedbackPage = lazy(() => import('./components/shop/customerFeedback/CustomerFeedbackPage'));
const ApprovalsPage = lazy(() => import('./pages/approvals/ApprovalsPage'));

/** Remount editor when :id changes so form state does not leak between recipes */
function RecipeEditRouteById() {
  const { id } = useParams<{ id: string }>();
  return <RecipeEditPage key={id} />;
}

/** Wraps children in a provider only when the related cloud feature is enabled. */
function FeatureProvider({
  enabled,
  provider: Provider,
  children,
}: {
  enabled: boolean;
  provider: React.ComponentType<{ children: React.ReactNode }>;
  children: React.ReactNode;
}) {
  return enabled ? <Provider>{children}</Provider> : <>{children}</>;
}

function AppLayout() {
  const [posFullScreen, setPosFullScreen] = useState(false);
  // Phone companion layout (overview + bottom nav) is cloud-only; standalone is a desktop POS.
  const isMobileViewport = useIsMobile();
  const isMobile = isMobileViewport && hasFeature('mobileOverview');
  const { pathname } = useLocation();
  const isPosRoute = pathname === '/pos';
  const isOrderCenterRoute = pathname === '/order-center' || pathname === '/mobile-orders' || pathname === '/voice-orders';
  const isMainDashboardRoute = pathname === '/';
  const isSettingsRoute = pathname === '/settings' || pathname.startsWith('/settings/');
  const isMobileOverviewRoute = isMobile && pathname === '/';
  const { user, isAuthenticated, logout } = useAuth();
  const navigate = useNavigate();
  const role = user?.role || 'pos_cashier';

  useAutoLogout(isAuthenticated, useCallback(() => {
    logout();
    navigate('/');
  }, [logout, navigate]));
  useEffect(() => {
    const handlePosFullScreen = (e: CustomEvent<{ enabled: boolean }>) => {
      setPosFullScreen(!!e.detail?.enabled);
    };
    window.addEventListener('pos:fullscreen', handlePosFullScreen as EventListener);
    return () => window.removeEventListener('pos:fullscreen', handlePosFullScreen as EventListener);
  }, []);

  // Leaving POS must restore sidebar/header — fullscreen flag lives in AppLayout, not on the POS route.
  useEffect(() => {
    if (pathname !== '/pos' && posFullScreen) {
      setPosFullScreen(false);
    }
  }, [pathname, posFullScreen]);

  useEffect(() => {
    if (pathname !== '/pos') return;
    return installElectronFocusRecovery();
  }, [pathname]);

  const routesContent = (
          <Suspense fallback={
            <div className="flex min-h-[60vh] items-center justify-center">
              <div className="relative h-12 w-12">
                <div className="absolute inset-0 rounded-full border-4 border-primary-100 dark:border-gray-700"></div>
                <div className="absolute inset-0 animate-spin rounded-full border-4 border-primary-600 border-t-transparent"></div>
              </div>
            </div>
          }>
            <div className="flex-1 min-h-0 flex flex-col">
            <InventoryProvider>
              <LoyaltyProvider>
                <POSProvider>
            <Routes>
              {/* Mobile: high-level system overview at home */}
              <Route
                path="/"
                element={
                  isMobile ? (
                    <MobileOverviewPage />
                  ) : role === 'pos_cashier' ? (
                    <Navigate to="/cashier-dashboard" replace />
                  ) : (
                    <DashboardPage />
                  )
                }
              />

              <Route
                path="/cashier-dashboard"
                element={
                  isMobile ? (
                    <Navigate to="/" replace />
                  ) : role === 'pos_cashier' ? (
                    <CashierDashboardPage />
                  ) : (
                    <Navigate to="/" replace />
                  )
                }
              />
              <Route path="/pos" element={<div className="flex-1 min-h-0 flex flex-col overflow-hidden h-full"><POSSalesPage /></div>} />
              <Route
                path="/sales-returns/new"
                element={['admin', 'pos_cashier'].includes(role) ? <SalesReturnCreatePage /> : <Navigate to="/" replace />}
              />
              {/* WP-24: the earlier returns dashboard (KPIs, returns list) stays available beside the merged list. */}
              <Route
                path="/sales-returns/analysis"
                element={['admin', 'pos_cashier', 'accountant'].includes(role) ? <SalesReturnListPage /> : <Navigate to="/" replace />}
              />
              <Route
                path="/sales-returns/:id"
                element={['admin', 'pos_cashier', 'accountant'].includes(role) ? <SalesReturnDetailPage /> : <Navigate to="/" replace />}
              />
              <Route
                path="/sales-returns"
                element={['admin', 'pos_cashier', 'accountant'].includes(role) ? <SalesAndReturnsPage /> : <Navigate to="/" replace />}
              />
              {hasFeature('orderCenter') && <Route path="/order-center" element={['admin', 'pos_cashier'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><OrderCenterPage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('mobileOrders') && <Route path="/mobile-orders" element={<Navigate to="/order-center" replace />} />}
              {hasFeature('voiceOrders') && <Route path="/voice-orders" element={<Navigate to="/order-center" replace />} />}
              {hasFeature('offers') && <Route path="/offers" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><OffersPage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('recipes') && <Route path="/recipes" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><RecipesListPage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('recipes') && <Route path="/recipes/new" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><RecipeEditPage key="new" /></div> : <Navigate to="/" replace />} />}
              {hasFeature('recipes') && <Route path="/recipes/:id" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><RecipeEditRouteById /></div> : <Navigate to="/" replace />} />}

              <Route path="/inventory" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><InventoryPage /></div> : <Navigate to="/" replace />} />
              <Route
                path="/procurement"
                element={
                  ['admin', 'accountant'].includes(role) ? (
                    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
                      <ProcurementPage />
                    </div>
                  ) : (
                    <Navigate to="/" replace />
                  )
                }
              />
              {hasFeature('loyaltyAdmin') && <Route path="/loyalty" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><LoyaltyPage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('customerFeedback') && <Route path="/customer-feedback" element={['admin', 'pos_cashier'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><CustomerFeedbackPage /></div> : <Navigate to="/" replace />} />}
              <Route path="/khata" element={['admin', 'pos_cashier', 'accountant'].includes(role) ? <KhataPage /> : <Navigate to="/" replace />} />
              {hasFeature('multiStore') && <Route path="/multi-store" element={role === 'admin' ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><MultiStorePage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('daySummary') && <Route path="/day" element={<div className="flex-1 min-h-0 overflow-auto"><DaySummaryPage /></div>} />}
              <Route path="/shifts" element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><ShiftsAdminPage /></div> : <Navigate to="/" replace />} />
              {hasFeature('biAnalytics') && <Route path="/analytics" element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><BIDashboardsPage /></div> : <Navigate to="/" replace />} />}
              <Route
                path="/dashboard/reports/*"
                element={
                  ['admin', 'accountant'].includes(role) ? (
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                      <ReportsPage />
                    </div>
                  ) : (
                    <Navigate to="/" replace />
                  )
                }
              />
              <Route
                path="/accounting/reports/daily/*"
                element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><DailyReportPage /></div> : <Navigate to="/" replace />}
              />
              <Route path="/accounting/source/:kind/:id" element={['admin','accountant'].includes(role)?<SourceView/>:<Navigate to="/" replace/>} />
              <Route path="/accounting" element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><AccountingPage /></div> : <Navigate to="/" replace />} />
              <Route path="/expenses" element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><ExpensePage /></div> : <Navigate to="/" replace />} />
              {hasFeature('forecast') && <Route path="/forecast" element={['admin', 'accountant'].includes(role) ? <div className="flex-1 min-h-0 flex flex-col overflow-hidden"><ForecastPage /></div> : <Navigate to="/" replace />} />}
              {hasFeature('corrections') && <Route path="/approvals" element={<div className="flex-1 min-h-0 overflow-auto"><ApprovalsPage /></div>} />}
              <Route path="/settings" element={<SettingsLayout />} />
              <Route path="/settings/:section" element={<SettingsLayout />} />

              <Route
                path="*"
                element={
                  <Navigate
                    to={isMobile ? '/' : role === 'pos_cashier' ? '/cashier-dashboard' : '/'}
                    replace
                  />
                }
              />
            </Routes>
                </POSProvider>
              </LoyaltyProvider>
            </InventoryProvider>
            </div>
          </Suspense>
  );

  return (
    <ReachabilityProvider>
    <ShellProvider>
    <ToastProvider>
    <ConfirmProvider>
    <BranchProvider>
      <ShopTimezoneProvider>
      <ConnectivityProvider>
      <AppProvider>
        <ShiftsProvider>
          <FeatureProvider enabled={hasFeature('mobileOrders')} provider={MobileOrdersProvider}>
          <FeatureProvider enabled={hasFeature('voiceOrders')} provider={VoiceOrdersProvider}>
          <InventoryPageHeaderProvider>
          <ProcurementPageHeaderProvider>
          {/* WP-06: the browser sync pipeline is Cloud only (Simple / Network never queue in the browser). */}
          {(hasFeature('offlineSaleQueue') || hasFeature('offlineWriteQueue')) && <SyncOnOnline />}
          <Suspense fallback={null}>
            <ShopRealtimeBridge />
          </Suspense>
      {/* `relative` is load-bearing: an absolutely positioned descendant with no positioned ancestor (every `.sr-only` label, e.g. the
          "Remind" header in the Dashboard's Khata table) is placed against the page, NOT this box, so this box's `overflow-hidden` and
          the pages' own scrollers do not clip it. It then stretched the document to the full height of the page content and the window
          scrollbar ran into a blank area below the app (physical 1.2.13 Dashboard defect). Making the shell the containing block keeps
          all of them inside it. */}
      <div className="relative flex h-screen flex-col overflow-hidden bg-background text-foreground" data-testid="app-shell-root">
        {isMobile ? (
          <>
            <main className="ml-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
              <div className={`page-container flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden ${isOrderCenterRoute ? 'overflow-y-hidden' : 'overflow-y-auto'}`}>
                {!posFullScreen && !isPosRoute && !isMobileOverviewRoute && (
                  <header className="mb-4 flex shrink-0 justify-end">
                    <AppHeaderToolbar />
                  </header>
                )}
                <OfflineBanner />
                <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${!posFullScreen ? 'pb-[calc(4.5rem+env(safe-area-inset-bottom))]' : ''}`}>
                  {routesContent}
                </div>
              </div>
            </main>
            {!posFullScreen && <MobileBottomNav role={role} />}
          </>
        ) : (
          <AppShell
            posFullScreen={posFullScreen}
            hideTopBar={posFullScreen || isPosRoute}
            scrollClassName={isOrderCenterRoute || isMainDashboardRoute || isSettingsRoute ? 'overflow-y-hidden' : 'overflow-y-auto'}
          >
            {routesContent}
          </AppShell>
        )}
      </div>
          </ProcurementPageHeaderProvider>
          </InventoryPageHeaderProvider>
          </FeatureProvider>
          </FeatureProvider>
        </ShiftsProvider>
      </AppProvider>
      </ConnectivityProvider>
      </ShopTimezoneProvider>
    </BranchProvider>
    </ConfirmProvider>
    </ToastProvider>
    </ShellProvider>
    </ReachabilityProvider>
  );
}

export default function App() {
  const { isAuthenticated, isLoading } = useAuth();
  const [authView, setAuthView] = useState<'login' | 'register'>('login');

  useEffect(() => {
    installDebugObservers();
  }, []);

  // Review F-4 / G-7: when the session outlived a restore from the Backups list, the sign-in page must not later say it
  // was signed out by that restore. Only the marker found when this signed-in screen opened is forgotten, 30 s later (a
  // session the restore ended is refused within seconds); a restore started after that keeps its own marker.
  useEffect(() => {
    if (!isAuthenticated) return;
    const mark = listRestoreMark();
    if (mark == null) return;
    const t = window.setTimeout(() => forgetListRestore(mark), 30_000);
    return () => window.clearTimeout(t);
  }, [isAuthenticated]);

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-foreground transition-colors duration-300">
        <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary" />
      </div>
    );
  }

  // WP-04: a Simple PC or Network Main PC with no shop yet sets the shop up first (a counter has no shop of its own).
  if (!isAuthenticated && IS_STANDALONE && MODE !== 'network-terminal' && getSetupStatus()?.provisioned === false) {
    return <FirstRunWizard />;
  }

  if (!isAuthenticated) {
    return (
      <>
        {authView === 'login' ? (
          <LoginPage onSwitchToRegister={() => setAuthView('register')} />
        ) : (
          <RegisterPage onSwitchToLogin={() => setAuthView('login')} />
        )}
        {hasFeature('pwa') && <PWAInstallPrompt />}
        {hasFeature('pwa') && <PWAReloadPrompt />}
        <RestoreIncompleteBanner />
        <RestoreFailureNotice />
      </>
    );
  }

  return (
    <>
      <AppLayout />
      {hasFeature('pwa') && <PWAInstallPrompt />}
      {hasFeature('pwa') && <PWAReloadPrompt />}
      <RestoreIncompleteBanner />
      <RestoreFailureNotice />
    </>
  );
}
