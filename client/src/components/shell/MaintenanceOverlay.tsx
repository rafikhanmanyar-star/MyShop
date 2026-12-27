import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../../config/apiUrl';

/** Fired by apiClient when the MyShop service answers 503 MAINTENANCE (a backup is being restored, WP-12). */
export const MAINTENANCE_EVENT = 'myshop:maintenance';

/**
 * WP-12: while the Main PC (or this PC) restores a backup, every screen pauses behind this overlay. It checks the
 * service every 3 s and reloads once the restore is over, so the counter shows the restored data. Nothing typed on
 * the screen is sent while it is up.
 */
export default function MaintenanceOverlay() {
  const [since, setSince] = useState<string | null>(null);
  useEffect(() => {
    const on = (e: Event) => setSince((e as CustomEvent).detail?.since ?? new Date().toISOString());
    window.addEventListener(MAINTENANCE_EVENT, on);
    return () => window.removeEventListener(MAINTENANCE_EVENT, on);
  }, []);
  // An idle screen makes no requests: also look at health every 10 s (it names a running restore).
  useEffect(() => {
    if (since) return;
    const id = window.setInterval(async () => {
      try {
        const r = await fetch(`${getApiBaseUrl()}/health`, { cache: 'no-store' });
        const b = r.ok ? await r.json() : null;
        if (b?.maintenance) setSince(new Date().toISOString());
      } catch {
        /* the service is restarting; the connection banner covers that */
      }
    }, 10_000);
    return () => window.clearInterval(id);
  }, [since]);
  useEffect(() => {
    if (!since) return;
    const id = window.setInterval(async () => {
      try {
        const r = await fetch(`${getApiBaseUrl()}/health`, { cache: 'no-store' });
        const b = r.ok ? await r.json() : null;
        if (b && !b.maintenance && b.status === 'healthy') window.location.reload();
      } catch {
        /* still restoring or restarting */
      }
    }, 3000);
    return () => window.clearInterval(id);
  }, [since]);
  if (!since) return null;
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="mt-title" className="fixed inset-0 z-[10003] grid place-items-center bg-bg/90 backdrop-blur-sm">
      <div className="w-[min(460px,calc(100vw-32px))] rounded-xl border border-border bg-surface-1 p-6 text-center shadow-soft">
        <div className="mx-auto mb-3 size-8 animate-spin rounded-full border-2 border-border border-t-brand" aria-hidden />
        <h2 id="mt-title" className="text-lg font-semibold">Restoring a backup</h2>
        <p className="mt-1 text-sm text-fg-muted">MyShop is paused for about a minute. This screen reloads by itself when the shop's data is ready.</p>
      </div>
    </div>
  );
}
