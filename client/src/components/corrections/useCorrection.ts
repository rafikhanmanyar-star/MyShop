import { useCallback, useEffect, useRef, useState } from 'react';
import {
  correctionsApi,
  newRequestKey,
  notifyCorrectionsChanged,
  type CorrectionAction,
  type CorrectionEntity,
  type CorrectionMessage,
  type CorrectionPreview,
  type SubmitResponse,
} from '../../services/correctionsApi';

/** Stock-only blockers of a reversal that do not apply to an edit (an edit keeps the sold units). */
const REVERSE_ONLY = new Set(['CONSUMED_NOT_COVERED', 'RESERVED', 'ON_HAND_NEGATIVE']);

export interface CorrectionState {
  preview: CorrectionPreview | null;
  hash: string | null;
  blocking: CorrectionMessage[];
  approvalRequired: boolean;
  pendingRequestId: string | null;
  loading: boolean;
  error: string | null;
  changed: boolean;
}

/**
 * Loads the real preview for the chosen action (Edit without changes yet: the reversal preview, for the
 * title and anything that blocks every correction) and submits with the preview's hash and one request key.
 */
export function useCorrection(
  entity: CorrectionEntity,
  id: string,
  action: CorrectionAction,
  edited: unknown,
  open: boolean,
  /** UAT F12: the drawer or safe a cash-moving correction uses (asked in the dialog when the server needs it). */
  cashSource: { shiftId?: string; safe?: boolean; note?: string } | null = null
) {
  const [s, setS] = useState<CorrectionState>({
    preview: null, hash: null, blocking: [], approvalRequired: false, pendingRequestId: null, loading: false, error: null, changed: false,
  });
  const keyRef = useRef(newRequestKey());
  const editPending = action === 'edit' && edited == null;

  const load = useCallback(async () => {
    setS((p) => ({ ...p, loading: true, error: null }));
    try {
      const r = cashSource
        ? await correctionsApi.preview(entity, id, editPending ? 'reverse' : action, editPending ? undefined : edited, cashSource)
        : await correctionsApi.preview(entity, id, editPending ? 'reverse' : action, editPending ? undefined : edited);
      setS((p) => ({
        ...p,
        preview: r.preview,
        hash: editPending ? null : r.previewHash,
        blocking: editPending ? r.blocking.filter((b) => !REVERSE_ONLY.has(b.code)) : r.blocking,
        approvalRequired: r.approvalRequired,
        pendingRequestId: r.pendingRequestId,
        loading: false,
      }));
    } catch (e: any) {
      setS((p) => ({ ...p, loading: false, error: e?.message || e?.error || 'Could not load the preview.' }));
    }
  }, [entity, id, action, edited, editPending, cashSource]);

  useEffect(() => {
    if (!open) return;
    // A typed safe note re-previews after a pause, not on every key.
    const t = window.setTimeout(() => void load(), cashSource?.safe ? 400 : 0);
    return () => window.clearTimeout(t);
  }, [open, load, cashSource]);

  const submit = useCallback(
    async (reason: string, opts: { approver?: { username: string; password: string }; sendForApproval?: boolean } = {}): Promise<SubmitResponse | null> => {
      setS((p) => ({ ...p, loading: true, error: null }));
      try {
        const r = await correctionsApi.submit({
          entity, id, action, reason, edited, previewHash: s.hash ?? undefined, idempotencyKey: keyRef.current, ...(cashSource ? { cashSource } : {}), ...opts,
        });
        setS((p) => ({ ...p, loading: false }));
        notifyCorrectionsChanged();
        return r;
      } catch (e: any) {
        const data = (e?.data ?? {}) as Record<string, any>;
        if (e?.code === 'PREVIEW_CHANGED' && data.preview) {
          keyRef.current = newRequestKey();
          setS((p) => ({ ...p, loading: false, preview: data.preview, hash: data.previewHash, changed: true, error: null }));
        } else if (e?.code === 'CORRECTION_BLOCKED' && Array.isArray(data.blocking)) {
          setS((p) => ({ ...p, loading: false, blocking: data.blocking }));
        } else {
          if (e?.status && e.status < 500 && e?.code !== 'APPROVER_INVALID') keyRef.current = newRequestKey();
          setS((p) => ({ ...p, loading: false, error: e?.message || e?.error || 'The correction could not be posted.' }));
        }
        return null;
      }
    },
    [entity, id, action, edited, s.hash, cashSource]
  );

  return { ...s, editPending, reload: load, submit };
}
