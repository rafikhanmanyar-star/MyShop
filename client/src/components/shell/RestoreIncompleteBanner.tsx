import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../../config/apiUrl';
import { IS_STANDALONE } from '../../config/edition';

type Incomplete = { safetyBackup?: string; since?: string };

/**
 * uat.29 R-1: after a restore that ended RESTORE_INCOMPLETE the server refuses every change until a restore completes,
 * and /api/health says so. This critical warning comes from the server, so it shows on every screen, after a reload and
 * in every browser, and it cannot be closed: it goes away only when the shop has been recovered.
 */
export default function RestoreIncompleteBanner({ intervalMs = 30_000 }: { intervalMs?: number }) {
  const [inc, setInc] = useState<Incomplete | null>(null);
  useEffect(() => {
    if (!IS_STANDALONE) return;
    let alive = true;
    const check = async () => {
      try {
        const r = await fetch(`${getApiBaseUrl()}/health`, { cache: 'no-store' });
        // review H-3: a 503 (the database check failed) still says whether the last restore was incomplete
        const body = await r.json().catch(() => null);
        if (alive && body && typeof body === 'object') setInc(body.restoreIncomplete ?? null);
      } catch { /* unreachable: keep what we last knew */ }
    };
    void check();
    const id = window.setInterval(check, intervalMs);
    return () => { alive = false; window.clearInterval(id); };
  }, [intervalMs]);
  if (!inc) return null;
  return (
    <div role="alert" data-testid="restore-incomplete"
      className="fixed inset-x-0 top-0 z-[10002] border-b-2 border-destructive bg-destructive px-4 py-3 text-sm text-white shadow-soft">
      <p className="font-semibold">The last restore did not finish. Do not use the shop.</p>
      <p className="mt-1">
        MyShop will not accept sales or other changes until the shop is recovered. Restore the safety backup
        {inc.safetyBackup ? <> <span className="font-mono">{inc.safetyBackup}</span></> : null}, or any good backup, in Settings › Backup &amp; restore, or contact MyShop support.
      </p>
    </div>
  );
}
