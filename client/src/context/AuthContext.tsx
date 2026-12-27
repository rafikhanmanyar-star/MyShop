import React, { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { shopCodeLogin } from '../config/shopCodeLogin';
import { apiClient } from '../services/apiClient';
import { reconcileBusinessContext } from '../services/businessContext';
import { authApi, type LoginResponse } from '../services/authApi';
import { getAppContext, setAppContext } from '../services/appContext';
import { isPosDesktopClient } from '../utils/isPosDesktopClient';
import { clearOfflineMirrorStores, ensureOfflineMirrorForTenant } from '../offline/localDb';
import { clearPosCatalogPreferences } from '../components/shop/pos/posCatalogStorage';

interface AuthState {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: { id: string; userId: string; username: string; name: string; role: string; tenantId: string } | null;
  tenant: { id: string; name: string; company_name: string } | null;
}

interface AuthContextValue extends AuthState {
  login: (username: string, password: string, orgId?: string) => Promise<void>;
  /** WP-08: take over a session returned by the server (Quick PIN switch). */
  adoptSession: (result: LoginResponse) => void;
  register: (data: { name: string; email: string; username: string; password: string; companyName?: string }) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    isAuthenticated: false,
    isLoading: true,
    user: null,
    tenant: null,
  });

  useEffect(() => {
    let cancelled = false;

    const handleExpired = () => {
      setState({ isAuthenticated: false, isLoading: false, user: null, tenant: null });
    };

    const initAuth = async () => {
      // Desktop POS: always show login on launch (no session restore from localStorage).
      if (isPosDesktopClient()) {
        if (apiClient.isAuthenticated()) {
          try {
            await authApi.logout();
          } catch {
            /* server unreachable — still clear local session */
          }
        }
        apiClient.clearAuth();
        try {
          localStorage.removeItem('pos_assigned_terminal_id');
        } catch {
          /* ignore quota / private mode */
        }
        if (!cancelled) {
          setState({ isAuthenticated: false, isLoading: false, user: null, tenant: null });
        }
        return;
      }

      const token = localStorage.getItem('auth_token');
      const tenantId = localStorage.getItem('tenant_id');

      if (token && tenantId && apiClient.isAuthenticated()) {
        try {
          const parts = token.split('.');
          const payload = JSON.parse(atob(parts[1]));
          if (!cancelled) {
            setState({
              isAuthenticated: true,
              isLoading: false,
              user: {
                id: payload.userId,
                userId: payload.userId,
                username: payload.username,
                name: payload.username,
                role: payload.role,
                tenantId: payload.tenantId,
              },
              tenant: { id: payload.tenantId, name: '', company_name: '' },
            });
          }
        } catch {
          if (!cancelled) {
            setState({ isAuthenticated: false, isLoading: false, user: null, tenant: null });
          }
        }
      } else if (!cancelled) {
        setState({ isAuthenticated: false, isLoading: false, user: null, tenant: null });
      }
    };

    void initAuth();
    window.addEventListener('auth:expired', handleExpired);
    return () => {
      cancelled = true;
      window.removeEventListener('auth:expired', handleExpired);
    };
  }, []);

  // The desktop app's profile outlives the shop's data (restore, reinstall): check what it saved against the shop before the screens rely on it.
  useEffect(() => {
    if (state.isAuthenticated) void reconcileBusinessContext();
  }, [state.isAuthenticated]);

  /** A signed-in session (password sign-in, or WP-08 Quick PIN switch) becomes the app's session. */
  const adoptSession = useCallback((result: LoginResponse) => {
    if (shopCodeLogin && (!result.token || !result.tenantId || !result.userId || !result.role)) {
      throw new Error('The server returned an incomplete sign-in response. Please try again.');
    }
    apiClient.setAuth(result.token, result.tenantId);

    if (result.posTerminalId) {
      try {
        localStorage.setItem('pos_assigned_terminal_id', result.posTerminalId);
      } catch {
        /* ignore quota / private mode */
      }
    } else {
      try {
        localStorage.removeItem('pos_assigned_terminal_id');
      } catch {
        /* ignore */
      }
    }

    // Persist branch context: if we had QR branch for this org, keep it and set API client
    const ctx = getAppContext();
    if (shopCodeLogin) {
      setAppContext({ organization_id: result.tenantId, branch_id: null, selected_by_qr: false });
      apiClient.setBranchId(null);
    } else if (ctx.branch_id && ctx.organization_id === result.tenantId) {
      apiClient.setBranchId(ctx.branch_id);
    } else if (ctx.organization_id !== result.tenantId) {
      setAppContext({ organization_id: result.tenantId, branch_id: null, selected_by_qr: false });
      apiClient.setBranchId(null);
    } else {
      apiClient.setBranchId(ctx.branch_id);
    }

    setState({
      isAuthenticated: true,
      isLoading: false,
      user: {
        id: result.userId,
        userId: result.userId,
        username: result.username,
        name: result.name,
        role: result.role,
        tenantId: result.tenantId,
      },
      tenant: { id: result.tenantId, name: result.name, company_name: '' },
    });

    void ensureOfflineMirrorForTenant(result.tenantId).catch(() => {});
  }, []);

  const login = useCallback(async (username: string, password: string, orgId?: string) => {
    const result: LoginResponse = await authApi.login({
      username,
      password,
      org_id: orgId,
      pos_client: isPosDesktopClient(),
    });
    adoptSession(result);
  }, [adoptSession]);

  const register = useCallback(async (data: { name: string; email: string; username: string; password: string; companyName?: string }) => {
    const result = await authApi.register(data);
    apiClient.setAuth(result.token, result.tenantId);
    setState({
      isAuthenticated: true,
      isLoading: false,
      user: {
        id: result.userId,
        userId: result.userId,
        username: result.username,
        name: result.name,
        role: result.role,
        tenantId: result.tenantId,
      },
      tenant: { id: result.tenantId, name: result.name, company_name: data.companyName || '' },
    });
  }, []);

  const logout = useCallback(() => {
    clearPosCatalogPreferences();
    void clearOfflineMirrorStores().catch(() => {});
    authApi.logout().catch(() => {});
    apiClient.clearAuth();
    apiClient.setBranchId(null);
    try {
      localStorage.removeItem('pos_assigned_terminal_id');
    } catch {
      /* ignore */
    }
    setState({ isAuthenticated: false, isLoading: false, user: null, tenant: null });
  }, []);

  return (
    <AuthContext.Provider value={{ ...state, login, adoptSession, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
