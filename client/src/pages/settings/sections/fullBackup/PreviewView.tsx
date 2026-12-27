import React from 'react';
import type { UserPreview } from '../../../../services/fullBackup';
import { Notice } from '../../SettingsKit';
import { formatFigure, megabytes, SourceAnomalyBadge, when } from './parts';

/**
 * What a restore would do, from the file alone (nothing has been changed). Shows the old shop, the figures the owner reconciles against,
 * the pictures, every change the restore makes, everything that is left out, and the facts of the old shop that it carries exactly as they are.
 */
export default function PreviewView({ pv }: { pv: UserPreview }) {
  const groups = Array.from(new Set(pv.figures.map((f) => f.group)));
  const compare = pv.kind === 'shop' && pv.destination.replacesCurrentData;
  const s = pv.source;
  return (
    <div className="grid gap-3.5" data-testid="fb-preview">
      <div className="grid gap-1 rounded-sm border border-line p-3" data-testid="fb-preview-source">
        <b className="text-sm">{s.companyName || s.shopName}{s.companyName && s.shopName && s.companyName !== s.shopName ? ` (${s.shopName})` : ''}</b>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta">
          <dt className="text-fg-muted">Backup made</dt><dd className="m-0">{when(s.createdAt)}</dd>
          <dt className="text-fg-muted">Made by</dt><dd className="m-0">MyShop {s.appVersion || 'unknown version'} ({s.edition === 'cloud' ? 'online edition' : 'this kind of computer'}) · data version {s.schema}</dd>
          <dt className="text-fg-muted">Times in the old shop</dt><dd className="m-0">stored in {s.storageTimezone}</dd>
          <dt className="text-fg-muted">The shop's calendar</dt><dd className="m-0">{s.businessTimezone}</dd>
          <dt className="text-fg-muted">File</dt><dd className="m-0">{megabytes(pv.file.bytes)} · {pv.file.encrypted ? 'protected by a passphrase' : 'not protected'}</dd>
          <dt className="text-fg-muted">Goes into</dt>
          <dd className="m-0">
            {pv.destination.replacesCurrentData
              ? <>this computer, <b>replacing everything</b> now in “{pv.destination.shop}”</>
              : pv.destination.fresh ? <>this new shop “{pv.destination.shop}” (nothing entered yet)</> : <>this shop “{pv.destination.shop}”</>}
          </dd>
        </dl>
        <div className="text-caption text-fg-subtle">{pv.timezoneNote}</div>
      </div>

      {pv.destination.replacesCurrentData && (
        <div data-testid="fb-replace-banner">
          <Notice tone="warn" className="grid gap-1">
            <b>Replace current shop from backup</b>
            <span>This will replace the current shop's business data with the state contained in the selected backup. A safety backup of the current shop will be created first. Nothing is merged: whatever is in the shop now and is not in the backup will be gone.</span>
            {pv.destination.replaces.length > 0 && (
              <span data-testid="fb-replaces">Current data that will be replaced: {pv.destination.replaces.map((r) => `${r.label} ${r.count.toLocaleString()}`).join(' · ')}.</span>
            )}
            {pv.destination.localUsers > 0 && <span>The accounts of this shop ({pv.destination.localUsers}), including the owner, and its terminals stay, and can still sign in.</span>}
          </Notice>
        </div>
      )}

      {pv.blockers.length > 0 && (
        <Notice tone="warn" className="grid gap-1" >
          <b>This backup cannot be restored here</b>
          <ul className="list-disc pl-4">{pv.blockers.map((b) => <li key={b.code}>{b.message}</li>)}</ul>
        </Notice>
      )}

      <div className="grid gap-2 md:grid-cols-2" data-testid="fb-preview-figures">
        {groups.map((g) => (
          <div key={g} className="rounded-sm border border-line p-2.5">
            <b className="text-xs uppercase tracking-wide text-fg-muted">{g}</b>
            <table className="mt-1 w-full text-meta">
              {compare && <thead><tr className="text-caption text-fg-subtle"><th className="text-left font-medium">Area</th><th className="text-right font-medium">Current</th><th className="text-right font-medium">After restore</th></tr></thead>}
              <tbody>
                {pv.figures.filter((f) => f.group === g).map((f) => (
                  <tr key={f.label}>
                    <td className="py-0.5 pr-2">{f.label}</td>
                    {compare && <td className="py-0.5 text-right tabular-nums text-fg-muted" data-testid={`cur-${f.label}`}>{f.current === undefined ? '—' : formatFigure({ value: f.current, unit: f.unit })}</td>}
                    <td className="py-0.5 text-right tabular-nums" data-testid={`fig-${f.label}`}>{formatFigure(f)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>

      <div className="rounded-sm border border-line p-2.5 text-meta" data-testid="fb-preview-files">
        <b className="text-xs uppercase tracking-wide text-fg-muted">Pictures and files — details</b>
        <div>{pv.files.found.toLocaleString()} files in the backup ({pv.files.megabytes.toLocaleString()} MB), {pv.files.references.toLocaleString()} places use them.</div>
        <div>Missing {pv.files.missing} · damaged {pv.files.damaged} · refused {pv.files.refused}{pv.files.missing + pv.files.damaged + pv.files.refused > 0 ? ' — those items are restored without a picture and listed afterwards.' : '.'}</div>
      </div>

      {pv.transformations.length > 0 && (
        <div className="grid gap-1" data-testid="fb-preview-changes">
          <b className="text-xs uppercase tracking-wide text-fg-muted">What the restore changes</b>
          <ul className="grid gap-1.5 text-meta">
            {pv.transformations.map((t) => <li key={t.id}><b>{t.title}.</b> {t.text}</li>)}
          </ul>
        </div>
      )}

      {pv.users.length > 0 && (
        <div className="grid gap-1" data-testid="fb-preview-users">
          <b className="text-xs uppercase tracking-wide text-fg-muted">Old user accounts (kept as history, cannot sign in)</b>
          <ul className="text-meta">
            {pv.users.map((u) => (
              <li key={u.username + u.name}>{u.name || u.username} — {u.role ?? 'user'} — stored as <b>{u.willBecome}</b>{u.renamed ? ' (renamed: that name is taken by this shop\'s owner)' : ''}</li>
            ))}
          </ul>
        </div>
      )}

      {pv.exclusions.length > 0 && (
        <details data-testid="fb-preview-exclusions">
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-fg-muted">What is left out ({pv.exclusions.length})</summary>
          <ul className="mt-1 max-h-48 list-disc overflow-y-auto pl-4 text-meta">
            {pv.exclusions.map((x, i) => <li key={i}><b>{x.what}</b>{x.rows ? ` (${x.rows.toLocaleString()} rows)` : ''} — {x.why}</li>)}
          </ul>
        </details>
      )}

      {pv.sourceAnomalies.length > 0 && (
        <div className="grid gap-1" data-testid="fb-preview-anomalies">
          <b className="text-xs uppercase tracking-wide text-fg-muted">Facts about the old shop's data (carried exactly, never repaired)</b>
          <div className="text-caption text-fg-subtle">These were already in the old shop. They are shown so you know about them; they are not faults of the restore.</div>
          <ul className="grid gap-1 text-meta">
            {pv.sourceAnomalies.map((a, i) => (
              <li key={a.code + i} className="grid grid-cols-[max-content_1fr] items-start gap-2"><SourceAnomalyBadge /> <span>{a.title}: <b className="tabular-nums">{a.count.toLocaleString()}</b></span></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
