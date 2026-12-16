import { shopCodeLogin } from '../config/shopCodeLogin';
import { getApiBaseUrl } from '../config/apiUrl';
import { getAppContext } from './appContext';
import { debugTrace, perfMark, perfMeasure } from '../utils/perfTrace';

export interface ApiError {
  error: string;
  message?: string;
  status?: number;
  /** True when the failure is likely unreachable server / restart / bad gateway (not app-level validation). */
  connectivity?: boolean;
}

class ApiClient {
  private baseUrl: string;
  private token: string | null = null;
  private tenantId: string | null = null;
  private branchId: string | null = null;

  constructor() {
    this.baseUrl = getApiBaseUrl();
    this.loadAuth();
    this.loadBranchFromContext();
  }

  private loadAuth(): void {
    if (typeof window !== 'undefined') {
      this.token = localStorage.getItem('auth_token');
      this.tenantId = localStorage.getItem('tenant_id');
    }
  }

  private loadBranchFromContext(): void {
    if (typeof window !== 'undefined') {
      const ctx = getAppContext();
      if (ctx.branch_id) this.branchId = ctx.branch_id;
    }
  }

  setAuth(token: string, tenantId: string): void {
    this.token = token;
    this.tenantId = tenantId;
    if (typeof window !== 'undefined') {
      localStorage.setItem('auth_token', token);
      localStorage.setItem('tenant_id', tenantId);
    }
  }

  setBranchId(branchId: string | null): void {
    this.branchId = branchId;
  }

  clearAuth(): void {
    this.token = null;
    this.tenantId = null;
    if (typeof window !== 'undefined') {
      localStorage.removeItem('auth_token');
      localStorage.removeItem('tenant_id');
    }
  }

  getToken(): string | null { return this.token; }
  getTenantId(): string | null { return this.tenantId; }
  getBranchId(): string | null { return this.branchId; }

  isAuthenticated(): boolean {
    if (!this.token) return false;
    try {
      const parts = this.token.split('.');
      if (parts.length !== 3) return false;
      const payload = JSON.parse(atob(parts[1]));
      return !(payload.exp && payload.exp * 1000 < Date.now());
    } catch {
      return false;
    }
  }

  private async request<T>(endpoint: string, options: RequestInit = {}, data?: any): Promise<T> {
    this.loadAuth();

    const isFormData = data instanceof FormData;
    const url = `${this.baseUrl}${endpoint}`;
    const headers: HeadersInit = {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...options.headers,
    };

    // Never attach a previous shop's bearer token or branch to a fresh web login.
    if (!(shopCodeLogin && endpoint === '/auth/login')) {
      if (this.token) {
        (headers as Record<string, string>)['Authorization'] = `Bearer ${this.token}`;
      }
      if (this.tenantId) {
        (headers as Record<string, string>)['x-org-id'] = this.tenantId;
      }
      if (this.branchId) {
        (headers as Record<string, string>)['x-branch-id'] = this.branchId;
      }
    }

    try {
      const body = isFormData ? data : (data ? JSON.stringify(data) : undefined);
      const response = await fetch(url, { ...options, headers, body });

      const contentType = response.headers.get('content-type') || '';
      const rawText = await response.text();
      const rawBytes = rawText.length;
      let responseData: Record<string, unknown> = {};
      if (rawText.trim()) {
        try {
          if (rawBytes > 200_000) {
            perfMark(`api:json-parse:${endpoint}`, { bytes: rawBytes });
          }
          responseData = JSON.parse(rawText) as Record<string, unknown>;
          if (rawBytes > 200_000) {
            perfMeasure(`api:json-parse:${endpoint}`, `api:json-parse:${endpoint}`, { bytes: rawBytes });
            debugTrace('api:json-parsed', { endpoint, kb: Math.round(rawBytes / 1024) });
          }
        } catch {
          if (!response.ok) {
            const statusMessages: Record<number, string> = {
              502: 'API server is unreachable or restarting (bad gateway). Please try again shortly.',
              503: 'API server is temporarily unavailable. It may be restarting—please try again in a moment.',
              504: 'Request timed out. The API server may be slow or restarting.',
            };
            const fallback =
              statusMessages[response.status]
              || `Server returned an unexpected response (HTTP ${response.status}).`;
            const msg = rawText.length < 400 ? rawText.trim() : fallback;
            const connectivity = response.status === 502 || response.status === 503 || response.status === 504;
            throw { error: msg, message: msg, status: response.status, connectivity };
          }
          return {} as T;
        }
      } else if (!contentType.includes('application/json') && !response.ok) {
        const statusMessages: Record<number, string> = {
          502: 'API server is unreachable or restarting (bad gateway). Please try again shortly.',
          503: 'API server is temporarily unavailable. It may be restarting—please try again in a moment.',
          504: 'Request timed out. The API server may be slow or restarting.',
        };
        const friendlyMsg =
          statusMessages[response.status]
          || `Server returned an unexpected response (HTTP ${response.status}).`;
        const connectivity = response.status === 502 || response.status === 503 || response.status === 504;
        throw { error: friendlyMsg, message: friendlyMsg, status: response.status, connectivity };
      }

      if (response.status === 401) {
        const hadToken = !!this.token;
        if (hadToken) {
          this.clearAuth();
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('auth:expired', { detail: responseData }));
          }
        }
        throw {
          error: (responseData.error as string) || 'Unauthorized',
          message: responseData.message as string | undefined,
          status: 401,
        };
      }

      if (!response.ok) {
        const connectivity =
          response.status === 502 || response.status === 503 || response.status === 504;
        const errText =
          (responseData.message as string)
          || (responseData.error as string)
          || 'Request failed';
        throw {
          error: (responseData.error as string) || (responseData.message as string) || 'Request failed',
          message: errText,
          status: response.status,
          lockedBy: responseData.lockedBy,
          connectivity,
        };
      }

      if (
        responseData &&
        typeof responseData === 'object' &&
        'success' in responseData &&
        (responseData as { success?: boolean }).success === false
      ) {
        const m = (responseData as { message?: string }).message || 'Request failed';
        throw { error: m, message: m, status: response.status };
      }

      return responseData as T;
    } catch (error) {
      if (error instanceof Error) {
        if (error.message.includes('Failed to fetch') || error.message.includes('NetworkError') || error.name === 'TypeError') {
          const msg =
            'Cannot reach the API server. It may be restarting or offline, or you may have no network connection.';
          throw {
            error: 'NetworkError',
            message: msg,
            status: 0,
            connectivity: true,
          };
        }
      }
      throw error;
    }
  }

  async get<T>(endpoint: string, headers?: HeadersInit): Promise<T> {
    return this.request<T>(endpoint, { method: 'GET', headers });
  }

  async post<T>(endpoint: string, data?: any, options: { headers?: HeadersInit } = {}): Promise<T> {
    return this.request<T>(endpoint, { method: 'POST', headers: options.headers }, data);
  }

  async put<T>(endpoint: string, data?: any, options: { headers?: HeadersInit } = {}): Promise<T> {
    return this.request<T>(endpoint, { method: 'PUT', headers: options.headers }, data);
  }

  async patch<T>(endpoint: string, data?: any, options: { headers?: HeadersInit } = {}): Promise<T> {
    return this.request<T>(endpoint, { method: 'PATCH', headers: options.headers }, data);
  }

  async delete<T>(endpoint: string): Promise<T> {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }

  /** Authenticated GET returning a binary body (e.g. CSV export download). */
  async getBlob(endpoint: string): Promise<Blob> {
    this.loadAuth();
    const url = `${this.baseUrl}${endpoint}`;
    const headers: HeadersInit = {};
    if (this.token) {
      (headers as Record<string, string>)['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.tenantId) {
      (headers as Record<string, string>)['x-org-id'] = this.tenantId;
    }
    if (this.branchId) {
      (headers as Record<string, string>)['x-branch-id'] = this.branchId;
    }
    const response = await fetch(url, { method: 'GET', headers });
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
      if (contentType.includes('application/json')) {
        const responseData = await response.json();
        throw {
          error: responseData.error || 'Request failed',
          message: responseData.message || responseData.error,
          status: response.status,
        };
      }
      throw { error: 'Download failed', message: `HTTP ${response.status}`, status: response.status };
    }
    return response.blob();
  }
}

export const apiClient = new ApiClient();
