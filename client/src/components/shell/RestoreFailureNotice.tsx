import React, { useEffect, useState } from 'react';
import { RESTORE_FAILURE_EVENT, forgetRestoreFailure, pendingRestoreFailure, type RestoreFailure } from '../../services/fullBackup';

/**
 * uat.28 retest R-1: how a failed restore ended, shown above everything (also above "Restoring a backup") and again
 * after the page reloads or the tab is signed out, until the owner closes it. Mounted on the sign-in page and in the app.
 */
export default function RestoreFailureNotice() {
  const [failure, setFailure] = useState<RestoreFailure | null>(() => pendingRestoreFailure());
  useEffect(() => {
    const on = (e: Event) => setFailure((e as CustomEvent<RestoreFailure>).detail ?? pendingRestoreFailure());
    window.addEventListener(RESTORE_FAILURE_EVENT, on);
    return () => window.removeEventListener(RESTORE_FAILURE_EVENT, on);
  }, []);
  if (!failure) return null;
  const close = () => { forgetRestoreFailure(); setFailure(null); };
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="rf-title" aria-describedby="rf-text" data-testid="restore-failure"
      className="fixed inset-0 z-[10004] grid place-items-center bg-bg/90 backdrop-blur-sm">
      <div className="w-[min(520px,calc(100vw-32px))] rounded-xl border border-border bg-surface-1 p-6 shadow-soft">
        <h2 id="rf-title" className="text-lg font-semibold text-destructive">{failure.title}</h2>
        <p id="rf-text" className="mt-2 whitespace-pre-line text-sm">{failure.text}</p>
        {failure.at && <p className="mt-2 text-caption text-fg-subtle">Restore tried on {new Date(failure.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} in this browser tab.</p>}
        <div className="mt-4 text-right">
          <button type="button" autoFocus onClick={close} className="rounded-md bg-brand px-4 py-2 text-sm font-semibold text-white">I have read this</button>
        </div>
      </div>
    </div>
  );
}
