import React, { useRef, useState } from 'react';
import Button from '../../../../components/ui/Button';
import { fullBackupApi, waitForJob, type FileRef, type FullBackupInfo, type VerifyResult } from '../../../../services/fullBackup';
import { Notice } from '../../SettingsKit';
import { ErrorNotice, PassphraseField, Progress, megabytes, when } from './parts';

export type Source = { kind: 'upload'; id: string; name: string; bytes: number } | { kind: 'history'; name: string };
export const refOf = (s: Source): FileRef => (s.kind === 'upload' ? { kind: 'upload', id: s.id } : { kind: 'history', name: s.name });

/** Choose a backup from the backup folder or any other place (a USB drive); the chosen file is copied for checking only. */
export function SourcePicker({ history, source, onSource, disabled }: { history: FullBackupInfo[]; source: Source | null; onSource: (s: Source | null) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy(true); setError(null);
    try {
      const up = await fullBackupApi.upload(f);
      onSource({ kind: 'upload', id: up.id, name: f.name, bytes: up.bytes });
    } catch (err) {
      setError(err);
      onSource(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-2">
      <input ref={input} type="file" accept=".myshopbackup" className="sr-only" aria-label="Choose a MyShop backup file (.myshopbackup)" data-testid="fb-file-input" onChange={(e) => void onFile(e)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" loading={busy} disabled={disabled || busy} onClick={() => input.current?.click()}>Choose a backup file…</Button>
        {history.length > 0 && (
          <select className="input w-auto" aria-label="Or choose a backup made on this computer" disabled={disabled || busy} value={source?.kind === 'history' ? source.name : ''}
            onChange={(e) => onSource(e.target.value ? { kind: 'history', name: e.target.value } : null)}>
            <option value="">…or one made on this computer</option>
            {history.map((b) => <option key={b.filename} value={b.filename}>{when(b.createdAt)} — {b.shop || 'shop'} — {megabytes(b.sizeInBytes)}</option>)}
          </select>
        )}
      </div>
      {source && <div className="text-meta" data-testid="fb-source">Chosen: <b>{source.name}</b>{source.kind === 'upload' ? ` (${megabytes(source.bytes)})` : ''}</div>}
      <ErrorNotice error={error} />
    </div>
  );
}

/** Verify Backup: read the whole file with its passphrase and check every part. Changes nothing. */
export default function VerifyPanel({ history, initial }: { history: FullBackupInfo[]; initial?: Source | null }) {
  const [source, setSource] = useState<Source | null>(initial ?? null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [ok, setOk] = useState<VerifyResult | null>(null);

  const run = async () => {
    if (!source) return;
    setBusy(true); setError(null); setOk(null);
    try {
      const r = await waitForJob(await fullBackupApi.startVerify(refOf(source), pass), setStep) as VerifyResult;
      setOk(r);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false); setStep(''); setPass('');
    }
  };

  return (
    <div className="grid gap-3" data-testid="fb-verify">
      <div className="text-sm">Reads the whole backup with its passphrase and checks that every part is complete and unchanged. Nothing in the shop is touched.</div>
      <SourcePicker history={history} source={source} onSource={(s) => { setSource(s); setOk(null); setError(null); }} disabled={busy} />
      <PassphraseField id="fb-verify-pass" label="Passphrase of this backup" value={pass} onChange={setPass} />
      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} disabled={!source || busy || !pass} onClick={() => void run()} data-testid="fb-verify-go">Verify Backup</Button>
        {busy && <Progress step={step} />}
      </div>
      <ErrorNotice error={error} />
      {ok && (
        <Notice tone="ok" className="grid gap-1" >
          <b data-testid="fb-verified">The backup is complete and unchanged.</b>
          <span>{ok.shop.companyName || ok.shop.name} · made {when(ok.createdAt)} · {megabytes(ok.bytes)} in {ok.entries.toLocaleString()} parts · checked in {ok.seconds} s</span>
          <span>{ok.kind === 'database' ? 'A whole-shop backup of a MyShop computer.' : 'A backup of a shop from the online edition.'}</span>
        </Notice>
      )}
    </div>
  );
}
