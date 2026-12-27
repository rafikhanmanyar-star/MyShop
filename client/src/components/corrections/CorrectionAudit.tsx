import React, { useEffect, useState } from 'react';
import { correctionsApi, type AuditEvent, type CorrectionEntity } from '../../services/correctionsApi';
import { AUDIT_ACTION, fmtDate, fmtDateTime } from './correctionText';

/** Audit trail card (prototype `.audit`): posted, then every correction with who, why and who approved. */
export default function CorrectionAudit({ entity, id, postedDate, refreshKey }: { entity: CorrectionEntity; id: string; postedDate?: string; refreshKey?: number }) {
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  useEffect(() => {
    let live = true;
    correctionsApi
      .audit(entity, id)
      .then((r) => live && setEvents(r.events))
      .catch(() => live && setEvents([]));
    return () => {
      live = false;
    };
  }, [entity, id, refreshKey]);

  return (
    <section aria-label="Audit trail" className="rounded-lg border border-border bg-surface-1">
      <h3 className="border-b border-border px-3.5 py-2 text-meta font-semibold text-fg">Audit trail</h3>
      <ul className="px-3.5 py-1.5 text-caption text-fg-muted [&>li]:border-b [&>li]:border-dashed [&>li]:border-border [&>li]:py-[3px] [&>li:last-child]:border-0">
        {postedDate && events !== null && !events.some((e) => e.action === 'history') && <li>{fmtDate(postedDate)} · Posted</li>}
        {(events ?? []).map((e, i) =>
          e.action === 'history' ? (
            <li key={i}>
              {fmtDateTime(e.at)} · {e.summary}
            </li>
          ) : (
          <li key={i}>
            {fmtDateTime(e.at)} · {AUDIT_ACTION[e.action] ?? e.action}
            {e.actorName ? ` by ${e.actorName}` : ''}
            {e.approverName ? `, approved by ${e.approverName}` : ''}
            {e.summary ? ` — ${e.summary}` : ''}
            {e.reason && e.action !== 'approval_failed' && e.action !== 'legacy_refused' ? ` · “${e.reason}”` : ''}
          </li>
          )
        )}
        <li className="text-fg-subtle">Edits and reversals appear here with the reason and who approved.</li>
      </ul>
    </section>
  );
}
