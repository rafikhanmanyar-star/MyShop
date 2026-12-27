import React, { useState, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { shopCodeLogin } from '../config/shopCodeLogin';
import { useAuth } from '../context/AuthContext';
import { Store, Eye, EyeOff, Building2 } from 'lucide-react';
import { getLoginOrgParamsFromUrl } from '../utils/urlParams';
import { setAppContext, getAppContext } from '../services/appContext';
import { authApi, type PublicOrganizationInfo, type PublicOrganizationListItem } from '../services/authApi';
import ThemeToggle from '../components/ui/ThemeToggle';
import { LAST_USERNAME_KEY } from '../components/shell/sessionKeys';
import { getSetupStatus, hasFeature } from '../config/edition';
import { pendingRestoreJob, listRestorePending, forgetListRestore } from '../services/fullBackup';

/** Company list, company lookup and self sign-up are Cloud-only (publicRegister): an offline shop has one hidden tenant. */
const cloudPublic = () => hasFeature('publicRegister');

function orgOptionLabel(row: PublicOrganizationListItem): string {
  const company = row.company_name?.trim();
  if (company) return company;
  return row.name?.trim() || row.id;
}

export default function LoginPage({ onSwitchToRegister }: { onSwitchToRegister: () => void }) {
  const { login } = useAuth();
  const location = useLocation();
  const [shopCode, setShopCode] = useState('');
  // "Switch user" in the account menu leaves the previous username here (read once).
  const [username, setUsername] = useState(() => {
    try {
      const last = localStorage.getItem(LAST_USERNAME_KEY) ?? '';
      localStorage.removeItem(LAST_USERNAME_KEY);
      return last;
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [orgInfo, setOrgInfo] = useState<PublicOrganizationInfo | null>(null);
  const [orgLoading, setOrgLoading] = useState(false);
  const [orgLookupFailed, setOrgLookupFailed] = useState(false);

  const [organizations, setOrganizations] = useState<PublicOrganizationListItem[]>([]);
  const [orgsLoading, setOrgsLoading] = useState(true);
  const [orgsLoadFailed, setOrgsLoadFailed] = useState(false);

  const [effectiveOrgId, setEffectiveOrgId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const { org_id } = getLoginOrgParamsFromUrl();
    return org_id?.trim() || getAppContext().organization_id;
  });
  const [branchForDisplay, setBranchForDisplay] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const { branch_id } = getLoginOrgParamsFromUrl();
    return branch_id?.trim() || getAppContext().branch_id;
  });

  useEffect(() => {
    const { org_id, branch_id } = getLoginOrgParamsFromUrl();
    if (shopCodeLogin) {
      // A link may suggest a shop code. Only a successful login sets tenant context.
      setShopCode(org_id?.toLowerCase() ?? '');
      return;
    }
    if (org_id) {
      if (branch_id) {
        setAppContext({ organization_id: org_id, branch_id, selected_by_qr: true });
      } else {
        setAppContext({ organization_id: org_id });
      }
      setEffectiveOrgId(org_id);
      setBranchForDisplay(branch_id);
    } else {
      const ctx = getAppContext();
      setEffectiveOrgId(ctx.organization_id);
      setBranchForDisplay(ctx.branch_id);
    }
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (shopCodeLogin) return;
    if (!cloudPublic()) {
      setOrgsLoading(false);
      return;
    }
    let cancelled = false;
    setOrgsLoading(true);
    setOrgsLoadFailed(false);
    authApi
      .listPublicOrganizations()
      .then((list) => {
        if (!cancelled) setOrganizations(list);
      })
      .catch(() => {
        if (!cancelled) setOrgsLoadFailed(true);
      })
      .finally(() => {
        if (!cancelled) setOrgsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (shopCodeLogin || orgsLoading || organizations.length !== 1 || effectiveOrgId) return;
    const id = organizations[0].id;
    setEffectiveOrgId(id);
    setAppContext({ organization_id: id });
  }, [orgsLoading, organizations, effectiveOrgId]);

  useEffect(() => {
    if (shopCodeLogin) return;
    if (!effectiveOrgId || !cloudPublic()) {
      setOrgInfo(null);
      setOrgLookupFailed(false);
      setOrgLoading(false);
      return;
    }

    let cancelled = false;
    setOrgLoading(true);
    setOrgLookupFailed(false);

    authApi
      .getPublicOrganization(effectiveOrgId, branchForDisplay)
      .then((data) => {
        if (!cancelled) {
          setOrgInfo(data);
          setOrgLookupFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOrgInfo(null);
          setOrgLookupFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setOrgLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveOrgId, branchForDisplay]);

  const handleOrgSelect = (value: string) => {
    if (!value) {
      setEffectiveOrgId(null);
      setBranchForDisplay(null);
      setAppContext({ organization_id: null, branch_id: null });
      return;
    }
    setEffectiveOrgId(value);
    setBranchForDisplay(null);
    setAppContext({ organization_id: value, branch_id: null });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const code = shopCode.trim().toLowerCase();
    if (shopCodeLogin && (!/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(code) || code.includes('--'))) {
      setError('Enter a shop code with 3–48 letters, numbers or single internal hyphens.');
      return;
    }
    if (!shopCodeLogin && organizations.length > 0 && !effectiveOrgId) {
      setError('Please select a company to sign in to.');
      return;
    }
    setLoading(true);
    try {
      await login(username, password, shopCodeLogin ? code : getAppContext().organization_id || undefined);
      forgetListRestore();
    } catch (err: any) {
      if (shopCodeLogin && err.status === 401) {
        setError('Check your shop code, username and password.');
      } else {
        setError(err.error || err.message || 'Login failed');
      }
    } finally {
      setLoading(false);
    }
  };

  const displayOrgName = orgInfo
    ? orgInfo.company_name?.trim() || orgInfo.name || 'Organization'
    : null;

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background p-4 text-foreground transition-colors duration-300">
      <div className="absolute right-4 top-4 z-10 flex items-center gap-2 sm:right-6 sm:top-6">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mb-4 inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-primary">
            <Store className="h-8 w-8 text-primary-foreground" />
          </div>
          <h1 className="text-3xl font-bold text-foreground">MyShop</h1>
          <p className="mt-1 text-muted-foreground">POS & Inventory Management</p>
        </div>

        <div className="rounded-2xl border border-border bg-card p-8 text-card-foreground shadow-erp-md">
          <h2 className="mb-2 text-xl font-semibold text-foreground">Sign in to your account</h2>

          {!cloudPublic() && getSetupStatus()?.shopName && (
            <p className="mb-4 text-sm text-muted-foreground">
              Signing in to <b className="text-foreground">{getSetupStatus()?.shopName}</b>
            </p>
          )}
          {cloudPublic() && !shopCodeLogin && (
          <div className="mb-4">
            <label className="mb-1 block text-sm font-medium text-foreground">Company</label>
            {orgsLoading && (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
                <span className="inline-block h-4 w-4 animate-pulse rounded-full bg-muted-foreground/30" />
                Loading companies…
              </div>
            )}
            {!orgsLoading && orgsLoadFailed && (
              <p className="text-sm text-muted-foreground">
                Could not load the company list. You can still sign in if your administrator gave you a link with{' '}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">?org=…</code> in the URL.
              </p>
            )}
            {!orgsLoading && !orgsLoadFailed && organizations.length > 0 && (
              <select
                value={effectiveOrgId ?? ''}
                onChange={(e) => handleOrgSelect(e.target.value)}
                className="input w-full"
                aria-label="Select company"
              >
                <option value="">Select a company…</option>
                {organizations.map((row) => (
                  <option key={row.id} value={row.id}>
                    {orgOptionLabel(row)}
                  </option>
                ))}
              </select>
            )}
            {!orgsLoading && !orgsLoadFailed && organizations.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No companies are registered yet. Use registration or a sign-in link from your administrator.
              </p>
            )}
          </div>
          )}

          {orgLoading && (
            <div className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
              <span className="inline-block h-4 w-4 animate-pulse rounded-full bg-muted-foreground/30" />
              Loading organization…
            </div>
          )}

          {!orgLoading && orgInfo && displayOrgName && (
            <div className="mb-4 rounded-lg border border-primary/25 bg-primary/5 px-3 py-3 text-sm">
              <div className="flex items-start gap-2.5">
                <Building2 className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
                <div className="min-w-0 text-left">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Signing in to
                  </p>
                  <p className="truncate font-semibold text-foreground">{displayOrgName}</p>
                  {orgInfo.branch_name && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Branch: <span className="font-medium text-foreground">{orgInfo.branch_name}</span>
                    </p>
                  )}
                  {orgInfo.slug && (
                    <p className="mt-1 font-mono text-xs text-muted-foreground">@{orgInfo.slug}</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {!orgLoading && orgLookupFailed && effectiveOrgId && (
            <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-200">
              Could not load details for this company. Check the selection or ask your administrator for the correct
              sign-in link.
            </div>
          )}

          {!cloudPublic() && listRestorePending() && !pendingRestoreJob() && (
            <div data-testid="restore-signed-out" className="mb-4 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2.5 text-sm">
              The backup was restored and you were signed out, because the restored shop has its own users. Sign in with an account from the backup.
            </div>
          )}

          {!cloudPublic() && pendingRestoreJob() && (
            // UAT26 D-3: a restore brings back the backup's own users, so this tab was signed out while it finished.
            <div data-testid="restore-signed-out" className="mb-4 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2.5 text-sm">
              A backup restore was running and signed you out, because the restored shop has its own users.
              Sign in with an account from the backup, then open Settings › Backup &amp; restore to see how the restore ended.
            </div>
          )}

          {error && (
            <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {shopCodeLogin && (
              <div>
                <label htmlFor="shop-code" className="mb-1 block text-sm font-medium text-foreground">Shop code</label>
                <input
                  id="shop-code"
                  className="input"
                  value={shopCode}
                  onChange={(e) => setShopCode(e.target.value)}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Enter your shop code"
                  required
                />
              </div>
            )}
            <div>
              <label htmlFor="login-username" className="mb-1 block text-sm font-medium text-foreground">Username</label>
              <input
                type="text"
                id="login-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                className="input"
                placeholder="Enter your username"
                autoComplete="username"
              />
            </div>
            <div>
              <label htmlFor="login-password" className="mb-1 block text-sm font-medium text-foreground">Password</label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  id="login-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="input pr-10"
                  placeholder="Enter your password"
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                </button>
              </div>
            </div>
            <button
              type="submit"
              disabled={loading}
              className="btn-primary w-full disabled:opacity-50"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>

          {cloudPublic() && !shopCodeLogin && (
          <div className="mt-6 text-center">
            <span className="text-sm text-muted-foreground">Don&apos;t have an account? </span>
            <button
              type="button"
              onClick={onSwitchToRegister}
              className="text-sm font-medium text-primary hover:underline"
            >
              Create one
            </button>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
