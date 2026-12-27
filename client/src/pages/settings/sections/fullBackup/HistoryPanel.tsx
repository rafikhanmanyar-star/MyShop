import React, { useState } from 'react';
import { dataApi } from '../../../../services/shopApi';
import { reloadAfterShopDataReplaced } from '../../../../services/businessContext';
import { Field } from '../../SettingsKit';
import Badge from '../../../../components/ui/Badge';
import Button from '../../../../components/ui/Button';
import { downloadFullBackup, fullBackupApi, saveJson, rememberListRestore, reportRestoreFailure, forgetRestoreFailure, type FullBackupHistory } from '../../../../services/fullBackup';
import { ErrorNotice, megabytes, when } from './parts';

/** Backup History: the full backups kept on this computer (anyone with the right may read it; only the owner verifies, saves and restores) and the restores done here. */
export default function HistoryPanel({ data, isOwner, onVerify, onRestore }: { data: FullBackupHistory | null; isOwner: boolean; onVerify: (name: string) => void; onRestore: (name: string) => void }) {
  const [error, setError] = useState<unknown>(null);
  const [undo, setUndo] = useState<{ filename: string; shopName: string } | null>(null);
  const [typed, setTyped] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const openUndo = async (filename: string) => {
    setError(null); setTyped(''); setPw('');
    try { setUndo({ filename, shopName: (await dataApi.backups.status()).shopName ?? '' }); } catch (e) { setError(e); }
  };
  const runUndo = async () => {
    if (!undo) return;
    setBusy(true); setError(null);
    try {
      rememberListRestore();
      await dataApi.backups.restore(undo.filename, typed, pw);
      forgetRestoreFailure();
      window.setTimeout(() => void reloadAfterShopDataReplaced(), 800);
    } catch (e) {
      reportRestoreFailure(e); setError(e); setBusy(false); setPw('');
    }
  };
  if (!data) return <div className="text-fg-subtle">Loading…</div>;
  return (
    <div className="grid gap-4" data-testid="fb-history">
      <ErrorNotice error={error} />
      <div>
        <b className="text-xs uppercase tracking-wide text-fg-muted">Full backups on this computer</b>
        <div className="text-caption text-fg-subtle">Folder: {data.folder}</div>
        <table className="mt-1.5 w-full border-collapse text-sm">
          <thead><tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted"><th className="px-3 py-2">Made</th><th className="px-3 py-2">Shop</th><th className="px-3 py-2 text-right">Size</th><th className="px-3 py-2">Version</th><th className="px-3 py-2"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {data.backups.length === 0 ? (
              <tr><td colSpan={5} className="px-3 py-5 text-center text-fg-subtle">No full backup yet. Use “Create Full Backup”.</td></tr>
            ) : data.backups.map((b) => (
              <tr key={b.filename} className="border-t border-border hover:bg-surface-2" data-testid="fb-history-row">
                <td className="px-3 py-2">{when(b.createdAt)}</td>
                <td className="px-3 py-2">{b.shop || '—'}</td>
                <td className="px-3 py-2 text-right tabular-nums">{megabytes(b.sizeInBytes)}{b.files ? ` · ${b.files} files` : ''}</td>
                <td className="px-3 py-2 tabular-nums">{b.appVersion || '—'}{b.secondCopy && <Badge tone="muted" className="ml-1.5">second copy</Badge>}</td>
                <td className="px-3 py-2 text-right">
                  {isOwner ? (
                    <span className="inline-flex gap-1">
                      <Button size="sm" variant="ghost" onClick={() => onVerify(b.filename)}>Verify</Button>
                      <Button size="sm" variant="ghost" onClick={() => void downloadFullBackup(b.filename).catch(setError)}>Save a copy</Button>
                      <Button size="sm" variant="ghost" onClick={() => onRestore(b.filename)}>Restore…</Button>
                    </span>
                  ) : <span className="text-caption text-fg-subtle">Owner restores</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div data-testid="fb-safety">
        <b className="text-xs uppercase tracking-wide text-fg-muted">Pre-restore safety backups</b>
        <div className="text-caption text-fg-subtle">MyShop makes one automatically before every restore. It holds the shop exactly as it was, so the previous state can be put back.</div>
        <table className="mt-1.5 w-full border-collapse text-sm">
          <thead><tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted"><th className="px-3 py-2">Made</th><th className="px-3 py-2">Kind</th><th className="px-3 py-2 text-right">Size</th><th className="px-3 py-2"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {(data.safety ?? []).length === 0 ? (
              <tr><td colSpan={4} className="px-3 py-5 text-center text-fg-subtle">None yet.</td></tr>
            ) : (data.safety ?? []).map((b) => (
              <tr key={b.filename} className="border-t border-border" data-testid="fb-safety-row">
                <td className="px-3 py-2">{when(b.createdAt)}</td>
                <td className="px-3 py-2">Pre-restore safety backup {b.verified ? <Badge tone="ok">verified</Badge> : <Badge tone="bad">not verified</Badge>}</td>
                <td className="px-3 py-2 text-right tabular-nums">{megabytes(b.sizeInBytes)}</td>
                <td className="px-3 py-2 text-right">{isOwner && b.verified ? <Button size="sm" variant="ghost" onClick={() => void openUndo(b.filename)}>Restore previous state…</Button> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {undo && (
          <div className="mt-2 grid gap-2.5 rounded-sm border border-line p-3" data-testid="fb-undo">
            <b className="text-sm">Put the previous state back</b>
            <div className="text-meta text-fg-muted">The shop is replaced by the state of this safety backup; what was entered after it is lost. A new safety backup is made first.</div>
            <Field label="Type the shop name to confirm" htmlFor="fb-undo-name" hint={`Shop name: ${undo.shopName}`}><input id="fb-undo-name" className="input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} /></Field>
            <Field label="Owner password" htmlFor="fb-undo-pw"><input id="fb-undo-pw" type="password" className="input" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
            <div className="flex gap-2">
              <Button variant="danger" loading={busy} disabled={!pw || !typed.trim() || busy} onClick={() => void runUndo()}>Restore previous state</Button>
              <Button variant="secondary" disabled={busy} onClick={() => setUndo(null)}>Cancel</Button>
            </div>
          </div>
        )}
      </div>
      <div>
        <b className="text-xs uppercase tracking-wide text-fg-muted">Restores done on this computer</b>
        <table className="mt-1.5 w-full border-collapse text-sm">
          <thead><tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted"><th className="px-3 py-2">Restored</th><th className="px-3 py-2">From</th><th className="px-3 py-2">Result</th><th className="px-3 py-2"><span className="sr-only">Report</span></th></tr></thead>
          <tbody>
            {data.restores.length === 0 ? (
              <tr><td colSpan={4} className="px-3 py-5 text-center text-fg-subtle">No restore yet.</td></tr>
            ) : data.restores.map((r) => (
              <tr key={r.restoreId} className="border-t border-border" data-testid="fb-restore-row">
                <td className="px-3 py-2">{when(r.restoredAt)}</td>
                <td className="px-3 py-2">{r.sourceShop || '—'}{r.backupCreatedAt ? ` (backup of ${when(r.backupCreatedAt)})` : ''}</td>
                <td className="px-3 py-2">{r.ok == null ? <Badge tone="muted">no report</Badge> : r.ok ? <Badge tone="ok">all checks matched</Badge> : <Badge tone="bad">see report</Badge>}</td>
                <td className="px-3 py-2 text-right">
                  <Button size="sm" variant="ghost" onClick={() => void fullBackupApi.report(r.restoreId).then((rep) => saveJson(rep, `restore-report_${r.restoreId.slice(0, 8)}.json`)).catch(setError)}>Report</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
