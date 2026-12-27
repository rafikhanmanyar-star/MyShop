/**
 * WP-17 corrections API (server: api/routes/corrections.ts). A preview runs the real correction and rolls
 * it back, so what the dialog shows is exactly what posting does.
 */
import { apiClient } from './apiClient';

export type CorrectionEntity = 'purchase_bill' | 'supplier_payment' | 'expense' | 'khata_payment' | 'khata_entry' | 'sale' | 'sales_return';
export type CorrectionAction = 'reverse' | 'edit';

export interface EffectRow {
  group: 'stock' | 'money' | 'books' | 'links';
  label: string;
  before?: number | null;
  after?: number | null;
  delta?: number | null;
  unit?: 'qty' | 'money';
  note?: string;
}

export interface CorrectionMessage {
  code: string;
  text: string;
  /** Documents to correct first or instead (e.g. the active returns of a sale), opened from the message. */
  links?: { entity: CorrectionEntity; id: string; label: string }[];
}

export interface CorrectionPreview {
  entity: CorrectionEntity;
  entityId: string;
  action: CorrectionAction;
  title: { kindLabel: string; ref: string; date: string; amount: number; status: string };
  postingDate: string;
  effects: EffectRow[];
  warnings: CorrectionMessage[];
  journalLines: { accountCode: string | null; accountName: string; debit: number; credit: number }[];
  numbers: { reversal?: string; corrected?: string };
}

export interface PreviewResponse {
  preview: CorrectionPreview;
  previewHash: string;
  blocking: CorrectionMessage[];
  approvalRequired: boolean;
  pendingRequestId: string | null;
}

export interface SubmitResponse {
  status: 'applied' | 'pending' | 'rejected' | 'expired';
  requestId: string;
  reversal?: { id: string; number: string };
  corrected?: { id: string; number: string };
  decisionReason?: string | null;
}

export interface CorrectionRequestRow {
  id: string;
  entity: CorrectionEntity;
  entityId: string;
  action: CorrectionAction;
  status: 'pending' | 'applied' | 'rejected' | 'expired';
  reason: string;
  title: CorrectionPreview['title'] | null;
  requestedBy: string | null;
  requestedAt: string;
  approverName: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  reversalNumber: string | null;
  correctedNumber: string | null;
}

export interface AuditEvent {
  at: string;
  action: string;
  actorName: string | null;
  approverName: string | null;
  reason: string | null;
  summary: string | null;
}

export interface SubmitInput {
  entity: CorrectionEntity;
  id: string;
  action: CorrectionAction;
  reason: string;
  edited?: unknown;
  previewHash?: string;
  idempotencyKey: string;
  approver?: { username: string; password: string };
  sendForApproval?: boolean;
  /** UAT F12: the drawer ({ shiftId }) or safe ({ safe, note }) of a correction that moves cash. */
  cashSource?: { shiftId?: string; safe?: boolean; note?: string } | null;
}

/** Event other screens listen to (lists refresh, the top-bar chip recounts). */
export const CORRECTIONS_CHANGED_EVENT = 'myshop:corrections-changed';
export function notifyCorrectionsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(CORRECTIONS_CHANGED_EVENT));
}

export function newRequestKey(): string {
  const rnd = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `corr-${rnd}`;
}

/** A change an out-of-date screen tried to make; the server refused it and the record is unchanged. */
export interface LegacyRefusal {
  id: string;
  at: string;
  action: string;
  entity: CorrectionEntity | 'journal';
  entityId: string;
  record: string;
  kind: string;
  label: string;
  amount: number | null;
  date: string;
  stillRecorded: boolean;
  status: string | null;
}

export const correctionsApi = {
  preview: (entity: CorrectionEntity, id: string, action: CorrectionAction, edited?: unknown, cashSource?: SubmitInput['cashSource']) =>
    apiClient.post<PreviewResponse>('/shop/corrections/preview', { entity, id, action, edited, cashSource: cashSource ?? undefined }),
  submit: (input: SubmitInput) => apiClient.post<SubmitResponse>('/shop/corrections', input),
  requests: (scope: 'waiting' | 'mine') => apiClient.get<CorrectionRequestRow[]>(`/shop/corrections/requests?scope=${scope}`),
  requestCount: () => apiClient.get<{ waiting: number; scope: 'waiting' | 'mine' }>('/shop/corrections/requests/count'),
  requestPreview: (id: string) =>
    apiClient.get<{ preview: CorrectionPreview; previewHash: string; blocking: CorrectionMessage[]; changed: boolean }>(`/shop/corrections/requests/${id}/preview`),
  approve: (id: string, confirmHash?: string) => apiClient.post<SubmitResponse>(`/shop/corrections/requests/${id}/approve`, { confirmHash }),
  reject: (id: string, reason: string) => apiClient.post<SubmitResponse>(`/shop/corrections/requests/${id}/reject`, { reason }),
  legacyRefusals: () => apiClient.get<{ refusals: LegacyRefusal[] }>('/shop/corrections/legacy-refusals'),
  ackLegacyRefusals: (ids: string[]) => apiClient.post<{ acknowledged: number }>('/shop/corrections/legacy-refusals/ack', { ids }),
  audit: (entity: CorrectionEntity, id: string) =>
    apiClient.get<{ events: AuditEvent[]; pending: { id: string; requestedBy: string; requestedAt: string; reason: string } | null }>(
      `/shop/corrections/audit?entity=${entity}&id=${encodeURIComponent(id)}`
    ),
};
