import { apiClient, CLIENT_HEADER } from '../../services/apiClient';
import { getApiBaseUrl } from '../../config/apiUrl';
import type { ApprovalKey, Approvals, SettingsSectionId } from '../../shared/settingsAccess';

export interface ApprovalsResponse {
  approvals: Approvals;
  enforcement: Record<ApprovalKey, { enforcedBy: string; enforced: boolean }>;
  updatedAt: string | null;
}

export interface LockHolder {
  userId: string;
  userName: string;
  acquiredAt: string;
  expiresAt: string;
}

export type LockStatus = { locked: false } | { locked: true; lockedBy: LockHolder };

/** WP-10 Settings API (server/api/routes/settings.ts). */
export const settingsApi = {
  getApprovals: () => apiClient.get<ApprovalsResponse>('/shop/settings/approvals'),
  putApprovals: (approvals: Approvals) => apiClient.put<ApprovalsResponse>('/shop/settings/approvals', { approvals }),
  getGeneral: () => apiClient.get<{ currency: string; serverTimeZone?: string }>('/shop/settings/general'),
  putGeneral: (data: { currency: string }) => apiClient.put<{ currency: string }>('/shop/settings/general', data),
  getLock: (section: SettingsSectionId) => apiClient.get<LockStatus>(`/shop/settings/locks/${section}`),
  lock: (section: SettingsSectionId, action: 'acquire' | 'heartbeat' | 'release', userName?: string) =>
    apiClient.post<{ acquired?: boolean; ok?: boolean; acquiredAt?: string; expiresAt?: string }>(`/shop/settings/locks/${section}`, {
      action,
      userName,
    }),
  /** Best-effort release while the window closes (normal requests are cancelled on unload). */
  releaseOnUnload: (section: SettingsSectionId) => {
    const token = apiClient.getToken() ?? localStorage.getItem('auth_token');
    const tenantId = apiClient.getTenantId() ?? localStorage.getItem('tenant_id');
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...CLIENT_HEADER };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (tenantId) headers['x-org-id'] = tenantId;
    const branchId = apiClient.getBranchId();
    if (branchId) headers['x-branch-id'] = branchId;
    void fetch(`${getApiBaseUrl()}/shop/settings/locks/${section}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'release' }),
      keepalive: true,
    }).catch(() => {});
  },
};

export interface TenantProfile {
  id: string;
  /** Owner / account name from registration. */
  name: string;
  /** Shop name (what the sidebar and setup status show). */
  company_name: string | null;
  phone: string | null;
  address: string | null;
  timezone: string | null;
}

/** Tenant row (owner-only API that had no UI before WP-10). */
export const tenantApi = {
  get: () => apiClient.get<TenantProfile>('/shop/tenant'),
  update: (data: Partial<Pick<TenantProfile, 'company_name' | 'phone' | 'address'>>) => apiClient.put<TenantProfile>('/shop/tenant', data),
};

export interface ShopProfile {
  name: string;
  phone: string;
  address: string;
  taxId: string;
  logoUrl: string;
  currency: string;
  timezone: string;
}

/** Shop profile: tenant row, receipt header and currency are saved in one server transaction. */
export const profileApi = {
  get: () => apiClient.get<ShopProfile>('/shop/settings/profile'),
  save: (p: ShopProfile) => apiClient.put<ShopProfile>('/shop/settings/profile', p),
};
