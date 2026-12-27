import { PortableExport } from './PortableTransfer';
import FullBackupPanel from './fullBackup/FullBackupPanel';
import { reloadAfterShopDataReplaced } from '../../../services/businessContext';
import React, { useCallback, useEffect, useState } from 'react';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { dataApi, type BackupEntry, type BackupStatus } from '../../../services/shopApi';
import { rememberListRestore, reportRestoreFailure, forgetRestoreFailure } from '../../../services/fullBackup';
import DangerConfirm from '../DangerConfirm';
import { Field, Notice, SectionHeading, Unavailable } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import { ageLabel } from '../../../utils/backupAge';

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const size = (b: number) => (b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / (1024 * 1024)).toFixed(2)} MB`);
const KIND: Record<BackupEntry['kind'], string> = { auto: 'Automatic', manual: 'Back up now', 'pre-upgrade': 'Before update', 'pre-restore': 'Before restore', legacy: 'Older format' };

/**
 * Backup & restore (WP-12, brief §5.11): the newest verified backup (green < 26 h, amber < 72 h, red otherwise), the
 * daily time and an optional second copy (USB drive / other disk), history (kind, version, size, verified, second
 * copy) and Restore. Owner and accountant back up; only the owner changes the schedule and restores, typing the
 * shop name and the owner password (the server checks both). A restore makes a safety backup first and changes
 * nothing if it fails.
 */
export default function BackupSection({ role, label }: SectionProps) {
  const toast = useToast();
  const isOwner = role === 'admin';
  const [list, setList] = useState<BackupEntry[] | null>(null);
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [target, setTarget] = useState<BackupEntry | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [password, setPassword] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [time, setTime] = useState('23:30');
  const [folder, setFolder] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [rows, st] = await Promise.all([dataApi.backups.list(), dataApi.backups.status()]);
      setList(Array.isArray(rows) ? rows : []);
      setStatus(st);
      setTime(st.settings.dailyTime);
      setFolder(st.settings.secondFolder ?? '');
    } catch (e: any) {
      setList([]);
      setError(e?.message || 'Could not list backups');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setCreating(true);
    try {
      const r = await dataApi.backups.create();
      toast.success(r.secondCopy ? 'Backup made and verified; second copy checked' : 'Backup made and verified');
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'Could not make the backup');
    } finally {
      setCreating(false);
    }
  };

  const saveSettings = async () => {
    setSavingSettings(true);
    try {
      await dataApi.backups.saveSettings({ dailyTime: time, secondFolder: folder.trim() || null });
      toast.success('Backup settings saved');
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'Could not save');
    } finally {
      setSavingSettings(false);
    }
  };

  const restore = async () => {
    if (!target || !status?.shopName) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      rememberListRestore();
      await dataApi.backups.restore(target.filename, status.shopName, password);
      forgetRestoreFailure();
      toast.success('Restored. A safety backup of the earlier data was made first. Reloading…');
      window.setTimeout(() => void reloadAfterShopDataReplaced(), 1200);
    } catch (e: any) {
      reportRestoreFailure(e);
      setRestoreError(e?.message || 'Could not restore the backup. Nothing was changed.');
      setRestoring(false);
    }
  };

  const tone = status?.state === 'ok' ? 'ok' : status?.state === 'warn' ? 'warn' : 'bad';
  const newer = (b: BackupEntry) => b.schemaVersion != null && status != null && b.schemaVersion > status.appSchemaVersion;

  return (
    <div className="max-w-[900px]">
      <SectionHeading>{label}</SectionHeading>

      <FullBackupPanel isOwner={isOwner} />

      <Card className="mt-3.5" title={<>Last backup {status && <Badge tone={status.state === 'none' ? 'bad' : tone} className="ml-1.5">{ageLabel(status.ageHours)}</Badge>}</>}
        actions={<Button size="sm" loading={creating} onClick={() => void create()}>Back up now</Button>}>
        {error && <Notice tone="warn">{error}</Notice>}
        {status && (
          <div className="grid gap-1.5 text-sm">
            {status.last ? (
              <div>
                {when(status.last.createdAt)} · {size(status.last.sizeInBytes)} · <b>verified</b>
                {status.last.secondCopy ? ' · second copy checked' : ''}
              </div>
            ) : (
              <div className="text-fg-muted">No verified backup yet. Make one now.</div>
            )}
            <div className="text-caption text-fg-subtle">
              Automatic backup every day at <b className="tabular-nums">{status.settings.dailyTime}</b>
              {' '}(if the PC is off then, within 5 minutes of the next start). Files are kept in {status.folder}.
            </div>
            {status.secondCopyWarning && <Notice tone="warn">{status.secondCopyWarning}</Notice>}
            {status.state === 'bad' && status.last && <Notice tone="warn">The newest backup is more than 3 days old. Make one now.</Notice>}
          </div>
        )}
      </Card>

      <Card title="Schedule and second copy" className="mt-3.5">
        <div className="grid gap-3.5 sm:grid-cols-[160px_1fr]">
          <Field label="Daily backup time" htmlFor="bk-time">
            <input id="bk-time" type="time" className="input" value={time} disabled={!isOwner} onChange={(e) => setTime(e.target.value)} />
          </Field>
          <Field
            label="Second copy folder (USB drive or another disk), optional"
            htmlFor="bk-folder"
            hint={
              status?.settings.secondFolder
                ? status.secondFolderPresent
                  ? 'Present. Each backup is copied there and checked.'
                  : 'Not present now (USB drive not plugged in?). Backups on this PC continue.'
                : 'For example E:\\MyShop Backups. Keep that drive away from this PC.'
            }
          >
            <input id="bk-folder" className="input" value={folder} disabled={!isOwner} placeholder="E:\MyShop Backups" onChange={(e) => setFolder(e.target.value)} />
          </Field>
        </div>
        <div className="mt-3 flex items-center gap-2.5">
          {isOwner ? (
            <Button size="sm" variant="secondary" loading={savingSettings} onClick={() => void saveSettings()}>Save</Button>
          ) : (
            <span className="text-caption text-fg-subtle">Only the owner changes the schedule.</span>
          )}
        </div>
      </Card>

      <Card title="Backups on this computer" padding="none" className="mt-3.5">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-surface-2 text-left text-xs font-semibold text-fg-muted">
              <th className="px-3 py-2.5">Taken</th>
              <th className="px-3 py-2.5">Kind</th>
              <th className="px-3 py-2.5">Version</th>
              <th className="px-3 py-2.5 text-right">Size</th>
              <th className="px-3 py-2.5">Checked</th>
              <th className="px-3 py-2.5"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {list == null ? (
              <tr><td colSpan={6} className="px-3 py-6 text-center text-fg-subtle">Loading…</td></tr>
            ) : list.length === 0 ? (
              <tr><td colSpan={6} className="px-3 py-6 text-center text-fg-subtle">No backups yet.</td></tr>
            ) : (
              list.map((b) => (
                <tr key={b.id} className="border-t border-border hover:bg-surface-2">
                  <td className="px-3 py-2.5">{when(b.createdAt)}</td>
                  <td className="px-3 py-2.5">{KIND[b.kind]}</td>
                  <td className="px-3 py-2.5 tabular-nums">{b.appVersion ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{size(b.sizeInBytes)}</td>
                  <td className="px-3 py-2.5">
                    {b.kind === 'legacy' ? <Badge tone="muted">not checked</Badge> : b.verified ? <Badge tone="ok">verified</Badge> : <Badge tone="bad">not verified</Badge>}
                    {b.secondCopy && <span className="ml-1.5 text-caption text-fg-subtle">+ second copy</span>}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    {!isOwner ? (
                      <span className="text-caption text-fg-subtle">Owner restores</span>
                    ) : newer(b) ? (
                      <span className="text-caption text-fg-subtle">From a newer MyShop</span>
                    ) : (b.verified || b.kind === 'legacy') ? (
                      <Button size="sm" variant="ghost" onClick={() => { setPassword(''); setRestoreError(null); setTarget(b); }}>Restore…</Button>
                    ) : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </Card>

      <Card title="Move a shop between editions" className="mt-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <PortableExport />
          <span className="text-caption text-fg-subtle">Import it on the other PC in Settings › Data import / export, into a new shop. Backups above restore on this PC.</span>
        </div>
      </Card>

      <DangerConfirm
        open={!!target}
        title={target ? `Restore the backup from ${when(target.createdAt)}?` : 'Restore backup?'}
        warning="Everything entered after this backup will be lost; the data is replaced, nothing is merged. A safety backup of the current data is made first. Counters pause for about a minute."
        shopName={status?.shopName ?? ''}
        confirmLabel="Restore"
        busy={restoring}
        onCancel={() => setTarget(null)}
        onConfirm={() => void restore()}
      >
        {target && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-fg-muted">Kind</dt><dd className="m-0">{KIND[target.kind]}</dd>
            <dt className="text-fg-muted">Version</dt><dd className="m-0">{target.appVersion ?? 'unknown (older format)'}</dd>
            {target.rowCounts && (
              <>
                <dt className="text-fg-muted">Contains</dt>
                <dd className="m-0">{[['sales', 'sales'], ['products', 'items'], ['customers', 'customers'], ['khataEntries', 'khata entries']].filter(([k]) => target.rowCounts?.[k] != null).map(([k, l]) => `${target.rowCounts![k].toLocaleString()} ${l}`).join(' · ')}</dd>
              </>
            )}
          </dl>
        )}
        <Field label="Owner password" htmlFor="bk-restore-pw" error={restoreError}>
          <input id="bk-restore-pw" type="password" className="input" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      </DangerConfirm>
    </div>
  );
}
