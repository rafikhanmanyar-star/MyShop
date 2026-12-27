import { apiClient } from './apiClient';

/** WP-05 Shop Network (Main PC): pairing requests, counters, this PC's network facts. Owner only. */
export interface PairRequest {
  id: string;
  deviceId: string;
  deviceName: string;
  appVersion: string | null;
  code: string;
  ip: string | null;
  createdAt: string;
}
export interface Terminal {
  id: string;
  name: string;
  code: string;
  deviceId: string | null;
  lastSeenAt: string | null;
  ip: string | null;
  appVersion: string | null;
  revokedAt: string | null;
  paired: boolean;
  isMain: boolean;
  online: boolean;
}
export interface LanInfo {
  hostname: string;
  addresses: string[];
  port: number;
  firewall: 'allowed' | 'missing' | 'unknown';
  profiles: { name: string; category: string }[];
}

export const lanApi = {
  requests: () => apiClient.get<PairRequest[]>('/lan/pair-requests'),
  approve: (id: string, name: string) => apiClient.post<{ terminalId: string; name: string }>(`/lan/pair-requests/${id}/approve`, { name }),
  reject: (id: string) => apiClient.post(`/lan/pair-requests/${id}/reject`, {}),
  terminals: () => apiClient.get<Terminal[]>('/lan/terminals'),
  revoke: (id: string) => apiClient.post(`/lan/terminals/${id}/revoke`, {}),
  rename: (id: string, name: string) => apiClient.post(`/lan/terminals/${id}/rename`, { name }),
  info: () => apiClient.get<LanInfo>('/lan/info'),
  /** This PC's own terminal (Network): the server derives it from the approved device, never from a request field. */
  me: () => apiClient.get<{ terminalId: string; terminalName: string; kind: string }>('/lan/me'),
};

/** "Online · 12 s ago", "Offline · 3 min", "Offline · yesterday", "Never connected". */
export function seenLabel(t: Pick<Terminal, 'online' | 'lastSeenAt' | 'revokedAt' | 'isMain'>, now = Date.now()): string {
  if (t.isMain) return 'This Main PC';
  if (t.revokedAt) return 'Removed';
  if (!t.lastSeenAt) return 'Never connected';
  const s = Math.max(0, Math.round((now - new Date(t.lastSeenAt).getTime()) / 1000));
  const ago = s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : s < 172800 ? 'yesterday' : `${Math.round(s / 86400)} days`;
  return `${t.online ? 'Online' : 'Offline'} · ${ago}`;
}
