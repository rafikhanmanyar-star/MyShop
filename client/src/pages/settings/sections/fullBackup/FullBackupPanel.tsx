import React, { useCallback, useEffect, useState } from 'react';
import Card from '../../../../components/ui/Card';
import { isCloud } from '../../../../config/edition';
import { fullBackupApi, pendingRestoreJob, type FullBackupHistory } from '../../../../services/fullBackup';
import CreatePanel from './CreatePanel';
import HistoryPanel from './HistoryPanel';
import RestorePanel from './RestorePanel';
import VerifyPanel, { type Source } from './VerifyPanel';

type Tab = 'create' | 'restore' | 'verify' | 'history';
const TABS: { id: Tab; label: string; owner: boolean }[] = [
  { id: 'create', label: 'Create Full Backup', owner: true },
  { id: 'restore', label: 'Restore Full Backup', owner: true },
  { id: 'verify', label: 'Verify Backup', owner: true },
  { id: 'history', label: 'Backup History', owner: false },
];

/**
 * Settings > Backup & restore > Full backup: one encrypted file with the whole shop (create), put back on this or a new computer (restore),
 * checked at any time (verify), and a record of both (history). Not shown in the online edition. Spreadsheet import / export lives elsewhere.
 */
export default function FullBackupPanel({ isOwner }: { isOwner: boolean }) {
  // a restore that was running when the page reloaded is picked up again on the Restore tab
  const [resume, setResume] = useState<string | null>(() => (isOwner && !isCloud() ? pendingRestoreJob() : null));
  const [tab, setTab] = useState<Tab>(resume ? 'restore' : isOwner ? 'create' : 'history');
  const [data, setData] = useState<FullBackupHistory | null>(null);
  const [preset, setPreset] = useState<Source | null>(null);
  const cloud = isCloud();

  const load = useCallback(() => { fullBackupApi.history().then(setData).catch(() => setData({ backups: [], restores: [], safety: [], folder: '' })); }, []);
  useEffect(() => { if (!cloud) load(); }, [cloud, load]);
  if (cloud) return null;

  const tabs = TABS.filter((t) => isOwner || !t.owner);
  const open = (t: Tab, name?: string) => { setPreset(name ? { kind: 'history', name } : null); setResume(null); setTab(t); };

  return (
    <Card title="Full backup of the whole shop" subtitle="One protected file with everything — to keep safe, or to move the shop to another computer" data-testid="fb-panel">
      <div role="tablist" aria-label="Full backup" className="mb-3.5 flex flex-wrap gap-1.5">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} id={`fb-tab-${t.id}`} onClick={() => open(t.id)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${tab === t.id ? 'bg-brand text-white' : 'bg-surface-2 text-fg-muted hover:text-fg'}`}>{t.label}</button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`fb-tab-${tab}`}>
        {tab === 'create' && isOwner && <CreatePanel onCreated={load} />}
        {tab === 'restore' && isOwner && <RestorePanel key={preset ? `h-${preset.kind === 'history' ? preset.name : ''}` : 'new'} history={data?.backups ?? []} initial={preset} resumeJobId={resume} />}
        {tab === 'verify' && isOwner && <VerifyPanel key={preset ? `v-${preset.kind === 'history' ? preset.name : ''}` : 'new'} history={data?.backups ?? []} initial={preset} />}
        {tab === 'history' && <HistoryPanel data={data} isOwner={isOwner} onVerify={(n) => open('verify', n)} onRestore={(n) => open('restore', n)} />}
      </div>
    </Card>
  );
}
