import React, { useState } from 'react';
import Button from '../../../../components/ui/Button';
import { useToast } from '../../../../components/ui/Toast';
import { downloadFullBackup, fullBackupApi, waitForJob, type FullBackupInfo } from '../../../../services/fullBackup';
import { Notice } from '../../SettingsKit';
import { ErrorNotice, MIN_PASSPHRASE, PassphraseField, Progress, megabytes, when } from './parts';

/**
 * Create Full Backup: one file with the whole shop (every record, the pictures), protected by a passphrase chosen here. MyShop checks the new
 * file by reading it back with that passphrase before it says it is done. The passphrase is never stored anywhere: nobody, including
 * MyShop, can open the file without it.
 */
export default function CreatePanel({ onCreated }: { onCreated: () => void }) {
  const toast = useToast();
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [made, setMade] = useState<FullBackupInfo | null>(null);

  const tooShort = pass.length > 0 && pass.trim().length < MIN_PASSPHRASE;
  const mismatch = again.length > 0 && again !== pass;
  const ready = pass.trim().length >= MIN_PASSPHRASE && again === pass;

  const run = async () => {
    setBusy(true); setError(null); setMade(null); setStep('Starting…');
    try {
      const info = await waitForJob(await fullBackupApi.startCreate(pass), setStep) as FullBackupInfo;
      setMade(info);
      setPass(''); setAgain('');
      toast.success('Full backup made and checked');
      onCreated();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setStep('');
    }
  };

  return (
    <div className="grid gap-3" data-testid="fb-create">
      <div className="text-sm">Makes one file with everything in this shop — items, stock, sales, customers, suppliers, accounts and all pictures — so the whole shop can be put back on this or another computer.</div>
      <div className="grid gap-3.5 sm:grid-cols-2">
        <PassphraseField id="fb-create-pass" label="Passphrase for this backup" value={pass} onChange={setPass} autoComplete="new-password"
          hint={`At least ${MIN_PASSPHRASE} characters. Use a sentence you can remember.`} error={tooShort ? `Use at least ${MIN_PASSPHRASE} characters.` : null} />
        <PassphraseField id="fb-create-pass2" label="Type the passphrase again" value={again} onChange={setAgain} autoComplete="new-password" error={mismatch ? 'The two passphrases are different.' : null} />
      </div>
      <Notice tone="warn"><b>Write the passphrase down and keep it safe.</b> MyShop does not keep it and cannot recover it. Without it the backup cannot be opened by anyone.</Notice>
      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} disabled={!ready || busy} onClick={() => void run()} data-testid="fb-create-go">Create Full Backup</Button>
        {busy && <Progress step={step} />}
      </div>
      <ErrorNotice error={error} />
      {made && (
        <Notice tone="ok" className="grid gap-1" >
          <b data-testid="fb-created">Backup made and checked.</b>
          <span>{made.filename} · {megabytes(made.sizeInBytes)} · {when(made.createdAt)}{made.secondCopy ? ' · second copy checked' : ''}</span>
          <span>It is kept in the backup folder of this computer. Copy it to a USB drive or another computer to keep it safe.</span>
          <span><Button size="sm" variant="secondary" onClick={() => void downloadFullBackup(made.filename).catch((e) => setError(e))}>Save a copy…</Button></span>
        </Notice>
      )}
    </div>
  );
}
