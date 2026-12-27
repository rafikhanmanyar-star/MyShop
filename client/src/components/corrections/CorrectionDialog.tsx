import React, { useEffect, useId, useRef, useState } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../context/AuthContext';
import type { CorrectionAction, CorrectionEntity, SubmitResponse } from '../../services/correctionsApi';
import CorrectionEffects, { InfoBox } from './CorrectionEffects';
import CorrectionAudit from './CorrectionAudit';
import { EDIT_UNAVAILABLE, EDITABLE, fmtDate, fmtMoney, KIND_LABEL, optionText, PARTIAL_RETURN_OPTION } from './correctionText';
import { useCorrection } from './useCorrection';
import CashSourcePicker, { type CashSourceChoice } from './CashSourcePicker';
import { announceShopDataChanged } from '../../services/shopDataEvents';

/** Server codes that mean "say which drawer or safe this correction's cash uses" (UAT F12). */
const CASH_SOURCE_CODES = new Set(['CASH_SOURCE_REQUIRED', 'DRAWER_NOT_FOUND', 'DRAWER_CLOSED', 'NOT_YOUR_DRAWER', 'SEVERAL_OPEN_SHIFTS', 'SAFE_NOTE_REQUIRED', 'SAFE_OWNER_ONLY', 'CASH_NEEDS_SHIFT', 'SAFE_ENTRY_NEEDS_SOURCE']); // uat.30: a safe entry goes back through the safe (owner)

export interface CorrectionDialogProps {
  open: boolean;
  entity: CorrectionEntity;
  id: string;
  initialAction?: CorrectionAction;
  /** Edit: the corrected values from the entry's own form. Without them, Edit shows "Continue to edit". */
  edited?: unknown;
  initialReason?: string;
  /** Opens the entry's own form in correction mode, carrying the reason. */
  onContinueEdit?: (reason: string) => void;
  onClose: () => void;
  onDone?: (r: SubmitResponse) => void;
  /** Sale only: offers "Partial return instead", which hands over to a Sales Return of this sale. */
  onPartialReturn?: (saleRef: string) => void;
  /** Opens a document named in a blocking message (e.g. a return to reverse before its sale). */
  onOpenLinked?: (entity: CorrectionEntity, id: string) => void;
}

type Choice = CorrectionAction | 'partial';

/**
 * Shared Corrections dialog (brief §5.14; prototype v11 `entryDlg`): choose Edit or Reverse, see exactly
 * what changes, give a reason, get approval when required, and see the audit trail. Nothing is deleted.
 */
export default function CorrectionDialog(p: CorrectionDialogProps) {
  const { user } = useAuth();
  const toast = useToast();
  const editUnavailable = EDIT_UNAVAILABLE[p.entity];
  const firstChoice = (): Choice => (editUnavailable ? 'reverse' : p.initialAction ?? (p.edited != null ? 'edit' : 'reverse'));
  const [choice, setChoice] = useState<Choice>(firstChoice);
  // "Partial return instead" posts nothing here; the reversal preview still loads for the title and the audit trail.
  const action: CorrectionAction = choice === 'partial' ? 'reverse' : choice;
  const partial = choice === 'partial';
  const [reason, setReason] = useState(p.initialReason ?? '');
  const [approver, setApprover] = useState({ username: '', password: '' });
  const reasonRef = useRef<HTMLInputElement>(null);
  const [cashSource, setCashSource] = useState<CashSourceChoice>(null);
  const c = useCorrection(p.entity, p.id, action, action === 'edit' ? p.edited : undefined, p.open, cashSource);
  const asksCashSource = cashSource != null || c.blocking.some((b) => CASH_SOURCE_CODES.has(b.code));
  const reasonId = useId();
  const canEdit = !editUnavailable && EDITABLE[p.entity] && (!!p.onContinueEdit || p.edited != null);
  const needsApproval = c.approvalRequired && user?.role === 'pos_cashier';
  const reasonOk = reason.trim().length >= 5;
  const blocked = c.blocking.length > 0 || !!c.pendingRequestId;
  const t = c.preview?.title;
  const ref = t?.ref ?? '';

  useEffect(() => {
    if (!p.open) return;
    setChoice(firstChoice());
    setReason(p.initialReason ?? '');
    setCashSource(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.open, p.id, p.initialAction, p.initialReason, p.edited]);

  const finish = (r: SubmitResponse | null) => {
    if (!r) return;
    if (r.status === 'pending') toast.success('Sent for approval · an owner or accountant will review it');
    else if (r.corrected) toast.success(`Corrected · ${r.reversal?.number ?? ''} and ${r.corrected.number} posted`);
    else toast.success(`Reversed · ${r.reversal?.number ?? ''} posted · ${ref} marked Reversed`);
    // 1.2.14: a posted correction changed sales, stock, Khata and the Dashboard figures: tell every screen now (a request sent for approval changed nothing yet)
    if (r.status !== 'pending') announceShopDataChanged('sale_corrected', { entity: p.entity, id: p.id });
    p.onDone?.(r);
    p.onClose();
  };

  const primary = async () => {
    if (partial) {
      p.onPartialReturn?.(ref);
      p.onClose();
      return;
    }
    if (!reasonOk || blocked || c.loading) return;
    if (c.editPending) {
      p.onContinueEdit?.(reason.trim());
      p.onClose();
      return;
    }
    finish(await c.submit(reason.trim(), needsApproval ? { approver } : {}));
  };
  const sendForApproval = async () => {
    if (!reasonOk || blocked || c.loading) return;
    finish(await c.submit(reason.trim(), { sendForApproval: true }));
  };

  const primaryLabel = partial ? 'Continue to return' : c.editPending ? 'Continue to edit' : action === 'reverse' ? 'Reverse entry' : 'Post correction';
  const approverReady = !needsApproval || c.editPending || (approver.username.trim() !== '' && approver.password !== '');
  const options: { key: Choice; title: string; detail: string; disabled?: boolean }[] = [
    ...(canEdit ? [{ key: 'edit' as Choice, ...optionText('edit', ref || 'this entry') }] : []),
    ...(editUnavailable ? [{ key: 'edit' as Choice, title: 'Edit this entry', detail: `Not available: ${editUnavailable}`, disabled: true }] : []),
    { key: 'reverse', ...optionText('reverse', ref || 'this entry') },
    ...(p.entity === 'sale' && p.onPartialReturn ? [{ key: 'partial' as Choice, ...PARTIAL_RETURN_OPTION }] : []),
  ];
  const title = (
    <span>
      {KIND_LABEL[p.entity]} {ref}{' '}
      {t && (
        <span className="text-meta font-normal text-fg-subtle">
          · {fmtDate(t.date)} · {fmtMoney(t.amount)} · posted
        </span>
      )}
    </span>
  );

  return (
    <Modal isOpen={p.open} onClose={p.onClose} title={title} size="md" className="sm:max-w-[640px]" initialFocusRef={reasonRef}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void primary();
        }}
      >
        <div role="radiogroup" aria-label="What to do" className="flex flex-col gap-2">
          {options.map((o) => {
            const sel = choice === o.key;
            return (
              <label
                key={o.key}
                className={`flex gap-2.5 rounded-md border px-3 py-2.5 ${o.disabled ? 'cursor-not-allowed border-border bg-surface-2' : 'cursor-pointer'} ${sel ? 'border-brand bg-brand-soft' : o.disabled ? '' : 'border-border-strong bg-surface-1'}`}
              >
                <input
                  type="radio"
                  name="corr-action"
                  value={o.key}
                  checked={sel}
                  disabled={o.disabled}
                  onChange={() => setChoice(o.key)}
                  className="mt-1 accent-[var(--brand)] disabled:opacity-40"
                />
                <span>
                  <b className={`block text-sm ${o.disabled ? 'text-fg-muted' : 'text-fg'}`}>{o.title}</b>
                  <span className="text-meta text-fg-muted">{o.detail}</span>
                </span>
              </label>
            );
          })}
        </div>

        {!partial && asksCashSource && (
          <CashSourcePicker value={cashSource} onChange={setCashSource} isOwner={user?.role === 'admin'} userId={user?.id} disabled={c.loading} />
        )}
        {c.changed && <InfoBox>What this correction does changed since you opened it. Check the figures again, then confirm.</InfoBox>}
        {c.pendingRequestId && <InfoBox>A correction of this entry is already waiting for approval. It can be decided on the Approvals page.</InfoBox>}
        {partial ? (
          <InfoBox>The Sales Return form opens with this sale selected. Choose the items that came back; the rest of the sale stays as it is.</InfoBox>
        ) : (
          <CorrectionEffects
            entity={p.entity}
            preview={c.preview}
            blocking={c.blocking}
            loading={c.loading}
            editPending={c.editPending}
            onOpenLinked={p.onOpenLinked ? (l) => p.onOpenLinked!(l.entity, l.id) : undefined}
          />
        )}

        <div className={partial ? 'hidden' : 'flex flex-col gap-[5px]'}>
          <label htmlFor={reasonId} className="text-meta font-medium text-fg-muted">
            Reason <span className="font-normal text-fg-subtle">(required, printed on the audit trail)</span>
          </label>
          <input
            id={reasonId}
            ref={reasonRef}
            className="input"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. wrong quantity on line 3, duplicate entry, customer returned everything"
            aria-invalid={reason !== '' && !reasonOk}
          />
          {reason !== '' && !reasonOk && <span className="text-caption text-danger">Give at least 5 characters.</span>}
        </div>

        {needsApproval && !c.editPending && !partial && (
          <fieldset className="flex flex-col gap-[5px]">
            <legend className="text-meta font-medium text-fg-muted">Owner or accountant approval</legend>
            <div className="flex flex-wrap gap-2">
              <input className="input w-40" aria-label="Approver username" autoComplete="off" placeholder="username"
                value={approver.username} onChange={(e) => setApprover((v) => ({ ...v, username: e.target.value }))} />
              <input className="input w-40" aria-label="Approver password or PIN" type="password" autoComplete="off" placeholder="password or PIN"
                value={approver.password} onChange={(e) => setApprover((v) => ({ ...v, password: e.target.value }))} />
            </div>
            <span className="text-caption text-fg-subtle">
              Cashiers can request a correction; an owner or accountant approves it here or later on the Approvals page.
            </span>
          </fieldset>
        )}

        {c.error && (
          <p role="alert" className="text-meta text-danger">
            {c.error}
          </p>
        )}

        <CorrectionAudit entity={p.entity} id={p.id} postedDate={t?.date} />

        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" onClick={p.onClose}>
            Cancel
          </Button>
          {needsApproval && !c.editPending && !partial && (
            <Button type="button" variant="secondary" disabled={!reasonOk || blocked || c.loading} onClick={() => void sendForApproval()}>
              Send for approval
            </Button>
          )}
          <Button
            type="submit"
            size="lg"
            variant={action === 'reverse' && !partial ? 'danger' : 'primary'}
            loading={c.loading && !!c.preview}
            disabled={partial ? false : !reasonOk || blocked || (!c.preview && !c.editPending) || !approverReady}
          >
            {primaryLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
