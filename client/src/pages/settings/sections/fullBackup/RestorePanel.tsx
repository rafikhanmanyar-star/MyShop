import React, { useEffect, useState } from 'react';
import Button from '../../../../components/ui/Button';
import { forgetRestoreJob, fullBackupApi, pendingRestoreJob, rememberRestoreJob, reportRestoreFailure, forgetRestoreFailure, waitForJob, type FullBackupInfo, type RestoreResult, type UserPreview } from '../../../../services/fullBackup';
import { Field, Notice } from '../../SettingsKit';
import PreviewView from './PreviewView';
import ResultView from './ResultView';
import { ErrorNotice, PassphraseField, Progress } from './parts';
import { refOf, SourcePicker, type Source } from './VerifyPanel';

type Phase = 'choose' | 'checking' | 'preview' | 'restoring' | 'done';

/**
 * Restore Full Backup, in the order the owner follows it: 1 choose the file, 2 passphrase, 3 verify, 4 preview, 5 confirm what changes and what is
 * left out, 6 restore, 7 the reconciliation. Nothing is changed before step 6; a restore either completes and reconciles or changes nothing.
 */
export default function RestorePanel({ history, initial, resumeJobId }: { history: FullBackupInfo[]; initial?: Source | null; resumeJobId?: string | null }) {
  const [source, setSource] = useState<Source | null>(initial ?? null);
  const [pass, setPass] = useState('');
  const [phase, setPhase] = useState<Phase>('choose');
  const [step, setStep] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [pv, setPv] = useState<UserPreview | null>(null);
  const [verified, setVerified] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [ackUsers, setAckUsers] = useState(false);
  const [ackReplace, setAckReplace] = useState(false);
  const [password, setPassword] = useState('');
  const [typedShop, setTypedShop] = useState('');
  const [result, setResult] = useState<RestoreResult | null>(null);

  // MyShop reloads this page itself while a restore switches over; pick the running restore up again and show how it ended
  useEffect(() => {
    if (!resumeJobId) return;
    let live = true;
    setPhase('restoring'); setStep('The restore is running…');
    (async () => {
      try {
        const r = await waitForJob(await fullBackupApi.job<RestoreResult>(resumeJobId), (s) => live && setStep(s));
        forgetRestoreFailure();
        if (live) { setResult(r); setPhase('done'); }
      } catch (e) {
        reportRestoreFailure(e, { started: true }); // review G-1: an accepted restore keeps any failure it reports
        if (live) { setError(e); setPhase('choose'); }
      } finally {
        forgetRestoreJob();
      }
    })();
    return () => { live = false; };
  }, [resumeJobId]);

  const reset = () => {
    setPhase('choose'); setPv(null); setVerified(false); setUnderstood(false); setAckUsers(false); setAckReplace(false); setPassword(''); setTypedShop(''); setError(null); setResult(null);
  };

  const check = async () => {
    if (!source) return;
    setPhase('checking'); setError(null); setPv(null); setVerified(false);
    try {
      setStep('Checking the whole file…');
      await waitForJob(await fullBackupApi.startVerify(refOf(source), pass), setStep);
      setVerified(true);
      setStep('Reading what it contains and what it would replace…');
      setPv(await fullBackupApi.preview(refOf(source), pass, {}));
      setPhase('preview');
    } catch (e) {
      setError(e);
      setPhase('choose');
    } finally {
      setStep('');
    }
  };

  const needUsers = !!pv?.requiredAcknowledgements.includes('acknowledgeUserCollisions');
  const needReplace = !!pv?.requiredAcknowledgements.includes('acknowledgeReplace');
  const blockers = (pv?.blockers ?? []).filter((b) => !(b.code === 'USER_NAME_COLLISION' && ackUsers) && !(b.code === 'REPLACE_NOT_CONFIRMED' && ackReplace));
  const shopMatches = !needReplace || (!!pv?.destination.shop && typedShop.trim().toLowerCase() === pv.destination.shop.trim().toLowerCase());
  const canGo = !!pv && blockers.length === 0 && understood && (!needUsers || ackUsers) && (!needReplace || ackReplace) && shopMatches && password.length > 0;

  const go = async () => {
    if (!source || !pv) return;
    setPhase('restoring'); setError(null);
    let accepted = false;
    try {
      const started = await fullBackupApi.startRestore(refOf(source), pass, { acknowledgeUserCollisions: ackUsers, acknowledgeReplace: needReplace && ackReplace }, { password, shopName: needReplace ? typedShop : undefined });
      rememberRestoreJob(started.id);
      accepted = true;
      const r = await waitForJob(started, setStep) as RestoreResult;
      forgetRestoreJob();
      forgetRestoreFailure();
      setResult(r);
      setPass(''); setPassword('');
      setPhase('done');
    } catch (e) {
      forgetRestoreJob();
      // review G-1: once the job was accepted, any failure is kept (it may come while "Restoring a backup" covers the page);
      // a refusal of the start itself (wrong password or shop name) stays inline.
      reportRestoreFailure(e, { started: accepted });
      setError(e);
      setPhase('preview');
      setPassword('');
    } finally {
      setStep('');
    }
  };

  if (phase === 'done' && result) {
    return <ResultView result={result} />;
  }
  if (phase === 'restoring' && resumeJobId && !pv) {
    return <div className="grid gap-2" data-testid="fb-resumed"><Progress step={step} /><div className="text-caption text-fg-subtle">MyShop is switching over to the restored shop. This page may reload once; the result is shown here when it is done.</div></div>;
  }

  return (
    <div className="grid gap-3.5" data-testid="fb-restore">
      {(phase === 'choose' || phase === 'checking') && (
        <>
          <ol className="grid list-decimal gap-0.5 pl-5 text-sm text-fg-muted">
            <li>Choose the backup file</li><li>Enter its passphrase</li><li>MyShop checks the whole file</li><li>You see what is inside and what will change</li><li>You confirm; MyShop restores and reconciles every total</li>
          </ol>
          <SourcePicker history={history} source={source} onSource={(s) => { setSource(s); setError(null); }} disabled={phase === 'checking'} />
          <PassphraseField id="fb-restore-pass" label="Passphrase of this backup" value={pass} onChange={setPass} />
          <div className="flex flex-wrap items-center gap-3">
            <Button loading={phase === 'checking'} disabled={!source || !pass || phase === 'checking'} onClick={() => void check()} data-testid="fb-restore-check">Verify and show what is inside</Button>
            {phase === 'checking' && <Progress step={step} />}
          </div>
          <ErrorNotice error={error} />
        </>
      )}

      {(phase === 'preview' || phase === 'restoring') && pv && (
        <>
          {verified && <Notice tone="ok"><b data-testid="fb-checked">The file is complete and the passphrase is right.</b> Nothing has been changed yet.</Notice>}
          <PreviewView pv={pv} />
          <div className="grid gap-2.5 rounded-sm border border-line p-3" data-testid="fb-confirm">
            <b className="text-sm">Confirm</b>
            <label className="flex items-start gap-2 text-meta"><input type="checkbox" checked={understood} disabled={phase === 'restoring'} onChange={(e) => setUnderstood(e.target.checked)} /> <span>I have read what will change and what is left out. The facts about the old shop's data are carried exactly as they are.</span></label>
            {needUsers && (
              <label className="flex items-start gap-2 text-meta"><input type="checkbox" checked={ackUsers} disabled={phase === 'restoring'} onChange={(e) => setAckUsers(e.target.checked)} />
                <span>Old users named {pv.users.filter((u) => u.renamed).map((u) => `“${u.username}” will be stored as “${u.willBecome}”`).join('; ')}. They are history only and cannot sign in. I accept this renaming.</span></label>
            )}
            {needReplace && (
              <>
                <label className="flex items-start gap-2 text-meta"><input type="checkbox" checked={ackReplace} disabled={phase === 'restoring'} onChange={(e) => setAckReplace(e.target.checked)} /> <span><b>I understand that the current shop data will be replaced.</b> Everything in the shop now that is not in the backup will be gone; nothing is merged. A safety backup of the current shop is made first and stays in Backup History.</span></label>
                <Field label="Type the shop name to confirm" htmlFor="fb-restore-shop" hint={`Shop name: ${pv.destination.shop}`}>
                  <input id="fb-restore-shop" className="input" autoComplete="off" value={typedShop} disabled={phase === 'restoring'} onChange={(e) => setTypedShop(e.target.value)} />
                </Field>
              </>
            )}
            <Field label="Owner password" htmlFor="fb-restore-owner-pw">
              <input id="fb-restore-owner-pw" type="password" className="input" autoComplete="current-password" value={password} disabled={phase === 'restoring'} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="danger" loading={phase === 'restoring'} disabled={!canGo || phase === 'restoring'} onClick={() => void go()} data-testid="fb-restore-go">Restore</Button>
              <Button variant="secondary" disabled={phase === 'restoring'} onClick={() => { setPass(''); reset(); }}>Cancel</Button>
              {phase === 'restoring' && <Progress step={step} />}
            </div>
            <ErrorNotice error={error} />
          </div>
        </>
      )}
    </div>
  );
}
