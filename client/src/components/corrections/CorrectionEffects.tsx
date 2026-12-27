import React, { useState } from 'react';
import type { CorrectionEntity, CorrectionMessage, CorrectionPreview, EffectRow } from '../../services/correctionsApi';
import { fmtMoney, fmtQty, KIND_EFFECTS, MANUAL_REVIEW } from './correctionText';

/**
 * "What changes" card (prototype `.card` + `.warnbox` / `.notice`): the exact before → after figures of
 * the real preview, the warnings (stock already sold, payments no longer applied), what blocks the
 * correction, and the accounting lines behind a toggle.
 */
function valueText(r: EffectRow, v: number | null | undefined): string {
  return r.unit === 'qty' ? fmtQty(v) : fmtMoney(v);
}

function Row({ r }: { r: EffectRow }) {
  const hasBA = r.before != null || r.after != null;
  return (
    <li className="flex items-baseline justify-between gap-3 py-0.5">
      <span className="min-w-0 text-fg">{r.label}</span>
      <span className="shrink-0 tabular-nums text-fg-muted">
        {hasBA ? (
          <>
            {valueText(r, r.before)} <span aria-hidden>→</span>
            <span className="sr-only"> to </span> <b className="font-semibold text-fg">{valueText(r, r.after)}</b>
          </>
        ) : r.delta != null ? (
          <b className="font-semibold text-fg">{valueText(r, r.delta)}</b>
        ) : null}
      </span>
    </li>
  );
}

export function WarnBox({ children }: { children: React.ReactNode }) {
  return <div className="rounded-md bg-warning-soft px-3 py-2 text-meta text-warning">{children}</div>;
}

export function InfoBox({ children }: { children: React.ReactNode }) {
  return <div className="rounded-md bg-info-soft px-3 py-2 text-meta text-info">{children}</div>;
}

export function BlockBox({ items, onOpenLinked }: { items: CorrectionMessage[]; onOpenLinked?: (l: NonNullable<CorrectionMessage['links']>[number]) => void }) {
  return (
    <div role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-meta text-danger">
      {items.map((b) => (
        <div key={b.code + b.text}>
          {MANUAL_REVIEW.has(b.code) && <p className="font-semibold">Needs manual review</p>}
          <p>{b.text}</p>
          {onOpenLinked && b.links && b.links.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {b.links.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  className="rounded-md border border-danger/40 bg-surface-1 px-2 py-0.5 text-caption font-medium text-danger hover:bg-danger-soft"
                  onClick={() => onOpenLinked(l)}
                >
                  Correct {l.label}…
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export default function CorrectionEffects({
  entity,
  preview,
  blocking,
  loading,
  editPending,
  onOpenLinked,
}: {
  entity: CorrectionEntity;
  preview: CorrectionPreview | null;
  blocking: CorrectionMessage[];
  loading: boolean;
  /** Edit chosen but the changes are not entered yet: list what can change; exact figures come before posting. */
  editPending: boolean;
  /** Opens a document named in a blocking message (e.g. "Reverse these returns first"). */
  onOpenLinked?: (l: NonNullable<CorrectionMessage['links']>[number]) => void;
}) {
  const [showLines, setShowLines] = useState(false);
  // Stock first, then money, then the books (prototype order).
  const ORDER = { stock: 0, money: 1, books: 2, links: 3 } as const;
  const rows = [...(preview?.effects ?? [])].sort((a, b) => ORDER[a.group] - ORDER[b.group]);
  const warnings = preview?.warnings ?? [];
  return (
    <section aria-label="What changes" className="rounded-lg border border-border bg-surface-1">
      <h3 className="border-b border-border px-3.5 py-2 text-meta font-semibold text-fg">What changes</h3>
      <div className="flex flex-col gap-2 px-3.5 py-2.5 text-meta">
        {editPending || (!preview && !loading) ? (
          <ul className="list-disc pl-[18px] text-fg">
            {KIND_EFFECTS[entity].map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        ) : loading && !preview ? (
          <p className="text-fg-subtle">Working out the exact effect…</p>
        ) : (
          <ul aria-label="Effects" className="divide-y divide-dashed divide-border">
            {rows.map((r, i) => (
              <Row key={`${r.label}-${i}`} r={r} />
            ))}
          </ul>
        )}
        {editPending &&
          warnings
            .filter((w) => w.code === 'STOCK_ALREADY_SOLD')
            .map((w, i) => (
              <WarnBox key={i}>
                {w.text.split('. ')[0]}. They stay with the corrected entry, so it must keep at least that many.
              </WarnBox>
            ))}
        {editPending && <p className="text-fg-subtle">The exact figures are shown before anything is posted.</p>}
        {!editPending &&
          warnings.map((w, i) =>
            w.code === 'STOCK_ALREADY_SOLD' || w.code === 'COST_UNCHANGED' ? (
              <WarnBox key={i}>{w.text}</WarnBox>
            ) : (
              <InfoBox key={i}>{w.text}</InfoBox>
            )
          )}
        {blocking.length > 0 && <BlockBox items={blocking} onOpenLinked={onOpenLinked} />}
        {!editPending && preview && preview.journalLines.length > 0 && (
          <div>
            <button type="button" className="text-caption font-medium text-brand hover:underline" aria-expanded={showLines} onClick={() => setShowLines((v) => !v)}>
              {showLines ? 'Hide accounting entries' : 'Show accounting entries'}
            </button>
            {showLines && (
              <table className="mt-1.5 w-full text-caption">
                <thead className="text-fg-subtle">
                  <tr>
                    <th className="text-left font-medium">Account</th>
                    <th className="text-right font-medium">Debit</th>
                    <th className="text-right font-medium">Credit</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.journalLines.map((l, i) => (
                    <tr key={i}>
                      <td className="py-0.5 text-fg">{l.accountCode ? `${l.accountCode} · ` : ''}{l.accountName}</td>
                      <td className="text-right tabular-nums">{l.debit ? fmtMoney(l.debit) : ''}</td>
                      <td className="text-right tabular-nums">{l.credit ? fmtMoney(l.credit) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
