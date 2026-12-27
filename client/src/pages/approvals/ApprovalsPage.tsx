import React, { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import Badge from '../../components/ui/Badge';
import EmptyState from '../../components/ui/EmptyState';
import { fmtDateTime, fmtMoney, KIND_LABEL } from '../../components/corrections/correctionText';
import { CORRECTIONS_CHANGED_EVENT, correctionsApi, type CorrectionRequestRow } from '../../services/correctionsApi';
import ApprovalDetail from './ApprovalDetail';
import {hasFeature} from '../../config/edition';
import CodDifferences from './CodDifferences';
import HeldSalesSection from './HeldSalesSection';
import { useSetPageTitle } from '../../components/shell/pageTitle';

const STATUS: Record<CorrectionRequestRow['status'], { label: string; tone: 'warn' | 'ok' | 'bad' | 'muted' }> = {
  pending: { label: 'Waiting for approval', tone: 'warn' },
  applied: { label: 'Approved', tone: 'ok' },
  rejected: { label: 'Rejected', tone: 'bad' },
  expired: { label: 'Could not be applied', tone: 'muted' },
};

/**
 * Approvals (plan §R.6). Owners and accountants: every request waiting for approval, with a live preview
 * and Approve / Reject. Cashiers: their own requests and what happened to each. Refreshes every 30 s.
 */
export default function ApprovalsPage() {
  const { user } = useAuth();
  return <ApprovalQueue key={JSON.stringify([user?.tenantId,user?.id,user?.role])} />;
}

function ApprovalQueue(){
  const {user}=useAuth();
  const version=React.useRef(0);
  const approver = user?.role === 'admin' || user?.role === 'accountant';
  const scope = approver ? 'waiting' : 'mine';
  useSetPageTitle(approver ? 'Waiting for approval' : 'My requests');
  const [rows, setRows] = useState<CorrectionRequestRow[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const seq=++version.current;
    try {
      const r = await correctionsApi.requests(scope);
      if(seq!==version.current)return;
      setRows(r);
      setError(null);
      setSelected((s) => (s && r.some((x) => x.id === s) ? s : approver ? r[0]?.id ?? null : null));
    } catch (e: any) {
      if(seq!==version.current)return;
      setRows(null);setSelected(null);
      setError('Could not load requests.');
    }
  }, [scope, approver]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    window.addEventListener(CORRECTIONS_CHANGED_EVENT, load);
    return () => {
      version.current++;
      window.clearInterval(t);
      window.removeEventListener(CORRECTIONS_CHANGED_EVENT, load);
    };
  }, [load]);

  const current = rows?.find((r) => r.id === selected) ?? null;
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4">
      {user?.role === 'admin' && hasFeature('heldSaleReview') && <HeldSalesSection />}
      {user?.role === 'admin' && <CodDifferences key={user.id} />}
      <p className="text-meta text-fg-muted">
        {approver
          ? 'Corrections cashiers asked for. Nothing changes in the books until you approve.'
          : 'Corrections you asked for, and what happened to each.'}
      </p>
      {error && (
        <p role="alert" className="text-meta text-danger">
          {error} <button onClick={()=>void load()} className="underline">Retry</button>
        </p>
      )}
      {!error && rows && rows.length === 0 ? (
        <EmptyState title={approver ? 'No correction requests are waiting' : 'You have not asked for any corrections'} />
      ) : (
        <div className={`grid gap-4 ${approver ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]' : ''}`}>
          <ul aria-label={approver ? 'Waiting for approval' : 'My requests'} className="flex flex-col gap-2">
            {(rows ?? []).map((r) => {
              const st = STATUS[r.status];
              const sel = r.id === selected;
              const body = (
                <>
                  <div className="flex items-baseline justify-between gap-2">
                    <b className="text-sm text-fg">
                      {r.action === 'edit' ? 'Edit' : 'Reverse'} {KIND_LABEL[r.entity]} {r.title?.ref ?? ''}
                    </b>
                    <span className="shrink-0 tabular-nums text-meta text-fg-muted">{r.title ? fmtMoney(r.title.amount) : ''}</span>
                  </div>
                  <div className="text-caption text-fg-muted">
                    {approver ? `${r.requestedBy ?? 'Cashier'} · ` : ''}
                    {fmtDateTime(r.requestedAt)} · “{r.reason}”
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-caption">
                    <Badge tone={st.tone}>{st.label}</Badge>
                    {r.status === 'applied' && r.reversalNumber && <span>{r.reversalNumber} posted{r.approverName ? ` · approved by ${r.approverName}` : ''}</span>}
                    {(r.status === 'rejected' || r.status === 'expired') && r.decisionReason && <span>{r.decisionReason}</span>}
                  </div>
                </>
              );
              return (
                <li key={r.id}>
                  {approver ? (
                    <button
                      type="button"
                      aria-current={sel ? 'true' : undefined}
                      onClick={() => setSelected(r.id)}
                      className={`w-full rounded-md border px-3 py-2.5 text-left ${sel ? 'border-brand bg-brand-soft' : 'border-border bg-surface-1 hover:border-border-strong'}`}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="rounded-md border border-border bg-surface-1 px-3 py-2.5">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
          {approver && current && (
            <div className="rounded-lg border border-border bg-surface-1 p-4">
              <ApprovalDetail row={current} onDecided={() => void load()} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
