import React from 'react';
import Button from '../../../../components/ui/Button';
import { saveJson, type RestoreResult } from '../../../../services/fullBackup';
import { reloadAfterShopDataReplaced } from '../../../../services/businessContext';
import { Notice } from '../../SettingsKit';
import { RestoreDefectBadge, SourceAnomalyBadge, when } from './parts';

const seconds = (a: string, b: string | null) => (b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000)) : null);

/** The outcome of a restore: the exact reconciliation, kept apart from the old shop's own anomalies. */
export default function ResultView({ result }: { result: RestoreResult }) {
  if (result.kind === 'database') {
    return (
      <div className="grid gap-2" data-testid="fb-result">
        <Notice tone="ok"><b>Restored.</b> This computer now holds the backup exactly as it was. A safety backup of the earlier data was made first{result.preRestoreBackup ? ` (${result.preRestoreBackup})` : ''}.
          {result.pictures ? ` Pictures: ${result.pictures.restored} put back, ${result.pictures.removed} removed.` : ''}</Notice>
        <Button className="justify-self-start" onClick={() => void reloadAfterShopDataReplaced()}>Reload MyShop</Button>
      </div>
    );
  }
  const s = result.summary;
  const took = seconds(s.startedAt, s.committedAt);
  const clean = result.ok && s.controlDifferences === 0 && s.integrity.restoreDefects.length === 0 && s.files.mismatches.length === 0;
  return (
    <div className="grid gap-3" data-testid="fb-result">
      <Notice tone={clean ? 'ok' : 'warn'}>
        <b data-testid="fb-verdict">{clean ? 'Restore complete. Every check matched.' : 'Restore finished, but something did not match. Read the details below.'}</b>
        {took != null && <> It took {took} seconds.</>} A safety backup of the earlier data was made first{result.preRestoreBackup ? ` (${result.preRestoreBackup})` : ''}.
      </Notice>

      <table className="text-meta" data-testid="fb-reconciliation">
        <tbody>
          <tr><td className="pr-4">Control totals compared with the backup</td><td className="text-right tabular-nums">{s.controlsCompared.toLocaleString()}</td></tr>
          <tr><td className="pr-4">Totals that differ without an explanation</td><td className="text-right tabular-nums" data-testid="fb-differences">{s.controlDifferences}</td></tr>
          <tr><td className="pr-4">Pictures and files expected / found / identical</td><td className="text-right tabular-nums">{s.files.expected.toLocaleString()} / {s.files.present.toLocaleString()} / {s.files.hashMatches.toLocaleString()}</td></tr>
          <tr><td className="pr-4">Times are stored in</td><td className="text-right">{s.timezone.declared} (copied exactly; {s.timezone.rebasedRows.toLocaleString()} rows made on this PC were re-expressed)</td></tr>
          <tr><td className="pr-4">Finished</td><td className="text-right">{when(s.committedAt)}</td></tr>
        </tbody>
      </table>

      {s.expectedDifferences.length > 0 && (
        <details data-testid="fb-expected" open>
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-fg-muted">Planned differences ({s.expectedDifferences.length}) — each one is explained</summary>
          <table className="mt-1 text-caption">
            <thead><tr><th className="text-left">What</th><th className="px-3 text-right">In the backup</th><th className="text-right">Now</th></tr></thead>
            <tbody>{s.expectedDifferences.map((d) => <tr key={d.key}><td>{d.label}</td><td className="px-3 text-right tabular-nums">{d.source}</td><td className="text-right tabular-nums">{d.destination}</td></tr>)}</tbody>
          </table>
        </details>
      )}

      <div className="grid gap-1" data-testid="fb-defects">
        <div className="flex items-center gap-2"><RestoreDefectBadge /> <b className="text-sm">{s.integrity.restoreDefects.length === 0 ? 'None' : s.integrity.restoreDefects.length}</b></div>
        {s.integrity.restoreDefects.length === 0
          ? <div className="text-caption text-fg-subtle">Nothing in the restored shop differs from the backup without a reason.</div>
          : (
            <ul className="text-meta">
              {s.integrity.restoreDefects.map((d) => <li key={d.code}><RestoreDefectBadge /> {d.description}: backup {d.source}, now {d.destination}</li>)}
            </ul>
          )}
      </div>

      <div className="grid gap-1" data-testid="fb-anomalies">
        <b className="text-xs uppercase tracking-wide text-fg-muted">Facts about the old shop's data, carried exactly</b>
        <div className="text-caption text-fg-subtle">These were in the old shop before the backup was made. The restore did not create them and did not change them.</div>
        <ul className="grid gap-1 text-meta">
          {s.integrity.preservedSourceAnomalies.map((a) => (
            <li key={a.code} className="grid grid-cols-[max-content_1fr] items-start gap-2">
              <SourceAnomalyBadge /> <span>{a.description}: backup <b className="tabular-nums">{a.source.toLocaleString()}</b> → now <b className="tabular-nums">{a.destination.toLocaleString()}</b>{a.status !== 'preserved' ? ` (${a.status})` : ''}</span>
            </li>
          ))}
        </ul>
      </div>

      <details>
        <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-fg-muted">Every kind of record: backup against now</summary>
        <table className="mt-1 text-caption">
          <thead><tr><th className="text-left">Records</th><th className="px-3 text-right">Backup</th><th className="text-right">Now</th></tr></thead>
          <tbody>{s.tables.filter((t) => t.source > 0 || t.destination > 0).map((t) => <tr key={t.table} className={t.source === t.destination || t.note ? '' : 'text-danger'}><td>{t.table.replace(/_/g, ' ')}{t.note ? ` — ${t.note}` : ''}</td><td className="px-3 text-right tabular-nums">{t.source.toLocaleString()}</td><td className="text-right tabular-nums">{t.destination.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </details>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => saveJson(result, `restore-report_${result.restoreId.slice(0, 8)}.json`)}>Download the reconciliation report</Button>
        <Button onClick={() => void reloadAfterShopDataReplaced()}>Reload MyShop</Button>
      </div>
    </div>
  );
}
