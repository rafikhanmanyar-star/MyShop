import { shopCodeLogin } from '../config/shopCodeLogin';
import { getApiBaseUrl } from '../config/apiUrl';
import { isOffline } from '../config/edition';
import { API_UNREACHABLE_EVENT, reachability } from '../components/shell/reachability';
import { clearAppContextBranch, getAppContext } from './appContext';
import { API_PROBLEM_EVENT, BRANCH_INVALID_EVENT, type ApiProblem } from './contextEvents';
import { debugTrace, perfMark, perfMeasure } from '../utils/perfTrace';

const CLIENT_ID = `app/${typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'}`;

/** The header every request from this app carries (streams too): the server stops out-of-date screens by it (CB-2). */
export const CLIENT_HEADER = { 'X-MyShop-Client': CLIENT_ID } as const;

export interface ApiError {
  error: string;
  message?: string;
  status?: number;
  /** True when the failure is likely unreachable server / restart / bad gateway (not app-level validation). */
  connectivity?: boolean;
  code?: string;
  data?: Record<string, unknown>;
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

  /**
   * The service refused the saved branch (INVALID_BRANCH): it is not a branch of this shop any more (the shop's data was replaced). Forget it, in memory and
   * in the profile, so no later request sends it.
   */
  private dropStaleBranch(): string | null {
    const stale = this.branchId;
    this.branchId = null;
    clearAppContextBranch();
    if (typeof window !== 'undefined' && stale) window.dispatchEvent(new CustomEvent(BRANCH_INVALID_EVENT, { detail: { stale } }));
    return stale;
  }

  /** Only for the multi-store Executive selector. The server validates the branch and role on each read. */
  getExecutiveReport<T>(query:string,branch:string|null):Promise<T>{
    return this.request<T>('/shop/reports/executive-summary?'+query,
      {method:'GET',headers:branch?{'x-branch-id':branch}:{}},undefined,true,true);
  }

  /** A GET that does not carry the saved branch (used to ask which branches exist, so the saved one can be checked). */
  async getWithoutBranch<T>(endpoint: string): Promise<T> {
    return this.request<T>(endpoint, { method: 'GET' }, undefined, true, true);
  }

  /** `healed`: the INVALID_BRANCH repair already ran for this call (it runs once, never in a loop). `skipBranch`: send no branch header. */
  private async request<T>(endpoint: string, options: RequestInit = {}, data?: any, healed = false, skipBranch = false): Promise<T> {
    this.loadAuth();

    // WP-06 (AD-8): Simple / Network never send a change while the MyShop service is known to be unreachable. It is
    // checked once more first (it may just have come back); if it is still unreachable the change is not sent and
    // the screen says it was not recorded. Cloud is not affected.
    const method = String(options.method || 'GET').toUpperCase();
    if (method !== 'GET' && isOffline() && reachability.state === 'unreachable' && (await reachability.recheck()) === 'unreachable') {
      const msg = "Not recorded: can't reach the MyShop service. Nothing was sent; try again when it answers.";
      throw { error: 'NetworkError', message: msg, status: 0, connectivity: true, notSent: true };
    }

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
      if (this.branchId && !skipBranch) {
        (headers as Record<string, string>)['x-branch-id'] = this.branchId;
      }
    }
    // WP-17: tells the server this is the current app (it shows refusals itself); screens loaded before WP-17
    // do not send it, so the server records their refused edits/deletes and this app lists them later.
    (headers as Record<string, string>)['X-MyShop-Client'] = CLIENT_ID;

    try {
      // A Blob/File (e.g. the portable export .zip) is sent as-is; the caller sets its Content-Type.
      const body = isFormData || (typeof Blob !== 'undefined' && data instanceof Blob) ? data : (data ? JSON.stringify(data) : undefined);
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
        // WP-12: a backup is being restored on the database PC; the maintenance overlay pauses every screen.
        if (response.status === 503 && responseData.code === 'MAINTENANCE' && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('myshop:maintenance', { detail: { since: responseData.since } }));
        }
        // The saved branch is not a branch of this shop any more: drop it and repeat the request ONCE without it (never in a loop).
        if (response.status === 403 && responseData.code === 'INVALID_BRANCH' && this.branchId && !healed && !skipBranch) {
          this.dropStaleBranch();
          return this.request<T>(endpoint, options, data, true, false);
        }
        if (response.status === 403 && typeof window !== 'undefined' && !skipBranch) {
          const kind = responseData.code === 'INVALID_BRANCH' ? 'invalid-branch' : responseData.code === 'TENANT_MISMATCH' ? 'wrong-shop' : null;
          // a rejected request must never pass for "no data": say so on screen
          if (kind) window.dispatchEvent(new CustomEvent<ApiProblem>(API_PROBLEM_EVENT, { detail: { kind, status: 403, code: String(responseData.code), path: endpoint } }));
        }
        const connectivity =
          response.status === 502 || response.status === 503 || response.status === 504;
        if (connectivity && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(API_UNREACHABLE_EVENT));
        const errText =
          (responseData.message as string)
          || (responseData.error as string)
          || 'Request failed';
        throw {
          error: (responseData.error as string) || (responseData.message as string) || 'Request failed',
          message: errText,
          status: response.status,
          lockedBy: responseData.lockedBy,
          code: responseData.code,
          field: responseData.field,
          connectivity,
          /** Full error body (e.g. WP-17 corrections: blocking reasons, a changed preview, entity/id). */
          data: responseData,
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
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(API_UNREACHABLE_EVENT));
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

  async get<T>(endpoint: string, headers?: HeadersInit, signal?: AbortSignal): Promise<T> {
    return this.request<T>(endpoint, { method: 'GET', headers, signal });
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
    // WP-17: tells the server this is the current app (it shows refusals itself); screens loaded before WP-17
    // do not send it, so the server records their refused edits/deletes and this app lists them later.
    (headers as Record<string, string>)['X-MyShop-Client'] = CLIENT_ID;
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
