import React, { useEffect, useRef, useState } from 'react';
import { Bell, KeyRound, Smartphone } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useMobileOrders, type MobileOrderBellAlert } from '../context/MobileOrdersContext';
import { hasFeature } from '../config/edition';
import UserMenu from './shell/UserMenu';

const MOBILE_ORDER_ROLES = ['admin', 'pos_cashier'];

/**
 * Notifications bell (cloud mobile orders) + account menu — used by the top bar and the POS strip.
 */
export function AppHeaderToolbar({ className = '' }: { className?: string }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const isAdmin = user?.role === 'admin';
  // MobileOrdersProvider is not mounted in the standalone edition — fall back to an empty bell.
  const mobileOrders = useMobileOrders() as ReturnType<typeof useMobileOrders> | null;
  const bellAlerts = mobileOrders?.bellAlerts ?? [];
  const dismissBellAlert = mobileOrders?.dismissBellAlert ?? (() => {});
  const clearBellAlerts = mobileOrders?.clearBellAlerts ?? (() => {});
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const showMobileBell = hasFeature('mobileOrders') && !!(user && MOBILE_ORDER_ROLES.includes(user.role));
  const badgeCount = showMobileBell ? bellAlerts.length : 0;

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpen]);

  const openBellAlert = (a: MobileOrderBellAlert) => {
    dismissBellAlert(a.orderId);
    setMenuOpen(false);
    if (a.alertType === 'password_reset') {
      if (isAdmin) {
        const id = a.loyaltyMemberId || a.customerId;
        if (id) {
          navigate(`/loyalty?tab=members&member=${encodeURIComponent(id)}`);
        } else {
          navigate('/loyalty?tab=members');
        }
      } else {
        navigate('/order-center');
      }
      return;
    }
    navigate(`/order-center?order=${encodeURIComponent(a.orderId)}&kind=cart`);
  };

  return (
    <div className={`flex shrink-0 flex-wrap items-center justify-end gap-2 sm:gap-3 ${className}`}>
      {showMobileBell && (
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            className="relative inline-flex size-9 items-center justify-center rounded-md border border-border bg-surface-1 text-fg-muted transition-colors hover:bg-surface-3 hover:text-fg"
            title="Shop notifications (mobile orders & password reset requests)"
            aria-label="Shop notifications"
            aria-expanded={menuOpen ? 'true' : 'false'}
            aria-haspopup="dialog"
          >
            <Bell className="h-5 w-5" strokeWidth={2} />
            {badgeCount > 0 && (
              <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-xs font-bold leading-none text-white shadow-sm dark:text-bg">
                {badgeCount > 99 ? '99+' : badgeCount}
              </span>
            )}
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 z-50 mt-2 w-[min(100vw-2rem,22rem)] overflow-hidden rounded-lg border border-border bg-surface-1 shadow-soft"
            >
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-fg-muted">
                  Notifications
                </span>
                {bellAlerts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      clearBellAlerts();
                      setMenuOpen(false);
                    }}
                    className="text-xs font-medium text-brand hover:underline"
                  >
                    Clear all
                  </button>
                )}
              </div>
              <div className="max-h-[min(60vh,20rem)] overflow-y-auto">
                {bellAlerts.length === 0 ? (
                  <p className="px-3 py-6 text-center text-sm text-fg-muted">
                    No new notifications
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {bellAlerts.map((a) => (
                      <li key={a.orderId}>
                        <button
                          type="button"
                          onClick={() => openBellAlert(a)}
                          className="flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-surface-2"
                        >
                          <span
                            className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                              a.alertType === 'password_reset'
                                ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                                : 'bg-indigo-100 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-300'
                            }`}
                          >
                            {a.alertType === 'password_reset' ? (
                              <KeyRound className="h-4 w-4" strokeWidth={2} />
                            ) : (
                              <Smartphone className="h-4 w-4" strokeWidth={2} />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block font-semibold text-fg">
                              {a.alertType === 'password_reset' ? 'Forgot password request' : a.orderNumber}
                            </span>
                            <span className="mt-0.5 block text-xs text-fg-muted">
                              {a.alertType === 'password_reset' ? (
                                <>
                                  {a.orderNumber}
                                  {a.phoneHint ? ` · ends ${a.phoneHint}` : ''}
                                  {' · Open loyalty profile to reset app password'}
                                </>
                              ) : (
                                <>
                                  {a.status ? `${a.status}` : 'New order'}
                                  {a.grandTotal != null && Number.isFinite(a.grandTotal)
                                    ? ` · PKR ${a.grandTotal.toLocaleString()}`
                                    : ''}
                                </>
                              )}
                            </span>
                          </span>
                          <span className="shrink-0 text-xs font-medium text-brand">
                            {a.alertType === 'password_reset' ? 'Profile' : 'Open'}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="border-t border-border px-3 py-2">
                <Link
                  to="/order-center"
                  className="block text-center text-xs font-semibold text-brand hover:underline"
                  onClick={() => setMenuOpen(false)}
                >
                  View all mobile orders
                </Link>
              </div>
            </div>
          )}
        </div>
      )}

      <UserMenu />
    </div>
  );
}

