import React, { useEffect, useState } from 'react';
import Button from '../../components/ui/Button';
import { useToast } from '../../components/ui/Toast';
import CorrectionEffects, { InfoBox } from '../../components/corrections/CorrectionEffects';
import { fmtDateTime, KIND_LABEL } from '../../components/corrections/correctionText';
import {
  correctionsApi,
  notifyCorrectionsChanged,
  type CorrectionMessage,
  type CorrectionPreview,
  type CorrectionRequestRow,
} from '../../services/correctionsApi';

/** One waiting request: the live preview (rebuilt now, as the cashier would post it) and the decision. */
export default function ApprovalDetail({ row, onDecided }: { row: CorrectionRequestRow; onDecided: () => void }) {
  const toast = useToast();
  const [preview, setPreview] = useState<CorrectionPreview | null>(null);
  const [blocking, setBlocking] = useState<CorrectionMessage[]>([]);
  const [changedHash, setChangedHash] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setPreview(null);
    setChangedHash(null);
    setRejecting(false);
    setError(null);
    correctionsApi
      .requestPreview(row.id)
      .then((r) => {
        if (!live) return;
        setPreview(r.preview);
        setBlocking(r.blocking);
        if (r.changed) setChangedHash(r.previewHash);
      })
      .catch((e) => live && setError(e?.message || 'Could not load the preview.'));
    return () => {
      live = false;
    };
  }, [row.id]);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await correctionsApi.approve(row.id, changedHash ?? undefined);
      toast.success(`Approved · ${r.reversal?.number ?? ''} posted`);
      notifyCorrectionsChanged();
      onDecided();
    } catch (e: any) {
      const data = (e?.data ?? {}) as Record<string, any>;
      if (e?.code === 'PREVIEW_CHANGED' && data.preview) {
        setPreview(data.preview);
        setChangedHash(data.previewHash);
      } else if (Array.isArray(data.blocking)) {
        setBlocking(data.blocking);
        notifyCorrectionsChanged();
      } else setError(e?.message || 'Could not approve.');
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    if (why.trim().length < 3) return;
    setBusy(true);
    try {
      await correctionsApi.reject(row.id, why.trim());
      toast.info('Request rejected');
      notifyCorrectionsChanged();
      onDecided();
    } catch (e: any) {
      setError(e?.message || 'Could not reject.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Request" className="flex flex-col gap-3">
      <header>
        <h2 className="text-base font-semibold text-fg">
          {row.action === 'edit' ? 'Edit' : 'Reverse'} {KIND_LABEL[row.entity]} {row.title?.ref ?? ''}
        </h2>
        <p className="text-meta text-fg-muted">
          Requested by {row.requestedBy ?? 'a cashier'} · {fmtDateTime(row.requestedAt)} · “{row.reason}”
        </p>
      </header>
      {changedHash && <InfoBox>The entry has changed since this was requested. Check the figures again before approving.</InfoBox>}
      <CorrectionEffects entity={row.entity} preview={preview} blocking={blocking} loading={!preview && !error} editPending={false} />
      {error && (
        <p role="alert" className="text-meta text-danger">
          {error}
        </p>
      )}
      {rejecting ? (
        <div className="flex flex-col gap-2">
          <label htmlFor="reject-why" className="text-meta font-medium text-fg-muted">
            Why is it rejected? <span className="font-normal text-fg-subtle">(the cashier sees this)</span>
          </label>
          <input id="reject-why" className="input" value={why} onChange={(e) => setWhy(e.target.value)} autoFocus />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRejecting(false)}>
              Back
            </Button>
            <Button variant="danger" disabled={why.trim().length < 3 || busy} onClick={() => void reject()}>
              Reject request
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => setRejecting(true)}>
            Reject…
          </Button>
          <Button disabled={busy || !preview || blocking.length > 0} loading={busy} onClick={() => void approve()}>
            {changedHash ? 'Approve with these figures' : 'Approve and post'}
          </Button>
        </div>
      )}
    </section>
  );
}
