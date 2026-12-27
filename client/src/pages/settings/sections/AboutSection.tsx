import React, { useEffect, useState } from 'react';
import Badge, { type BadgeTone } from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { getApiBaseUrl } from '../../../config/apiUrl';
import { MODE } from '../../../config/edition';
import { Notice, SectionHeading, Unavailable } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import { updateView, type UpdatePayload } from './updateState';

const MODES: Record<string, { name: string; short: string; tone: BadgeTone; db: string }> = {
  simple: { name: 'Simple POS', short: 'Simple', tone: 'ok', db: 'Local database on this PC' },
  network: { name: 'Shop Network', short: 'Network', tone: 'info', db: 'Local database on the Main PC' },
  cloud: { name: 'MyShop Cloud', short: 'Cloud', tone: 'brand', db: 'Cloud database' },
};

/**
 * About & updates (prototype `s-*-about*`): edition, version and channel, database health,
 * service, logs; the software-update card follows the desktop updater's `update-status` events.
 * Install from USB (WP-13) and Upgrade edition (WP-21 / WP-04) are shown unavailable.
 */
export default function AboutSection({ edition, role, label }: SectionProps) {
  const toast = useToast();
  const m = MODES[edition];
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  const desktop = !!api?.onUpdateStatus;
  const [version, setVersion] = useState<string>(typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '');
  const [health, setHealth] = useState<'unknown' | 'ok' | 'down'>('unknown');
  const [status, setStatus] = useState<UpdatePayload | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  useEffect(() => {
    void api?.getAppVersion?.().then((v) => v && setVersion(v));
    const off = api?.onUpdateStatus?.((p) => {
      setStatus(p);
      if (p.status === 'not-available' || p.status === 'available') setCheckedAt(new Date());
    });
    return () => off?.();
  }, [api]);

  useEffect(() => {
    let alive = true;
    fetch(`${getApiBaseUrl()}/health`, { cache: 'no-store' })
      .then(async (r) => {
        const b = r.ok ? await r.json().catch(() => null) : null;
        if (alive) setHealth(r.ok && b?.database === 'connected' ? 'ok' : 'down');
      })
      .catch(() => alive && setHealth('down'));
    return () => {
      alive = false;
    };
  }, []);

  const view = updateView(status);
  const cloud = edition === 'cloud';
  const owner = role === 'admin';

  return (
    <div className="max-w-[600px]">
      <SectionHeading>{label}</SectionHeading>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-1 text-sm">
        <dt className="text-fg-muted">Edition</dt>
        <dd className="m-0">
          {m.name} <Badge tone={m.tone}>{m.short}</Badge>
        </dd>
        <dt className="text-fg-muted">Version</dt>
        <dd className="m-0 tabular-nums">
          {version || '—'} {cloud ? '(cloud channel)' : '(manual updates)'}
        </dd>
        <dt className="text-fg-muted">Database</dt>
        <dd className="m-0">
          {m.db} ·{' '}
          <Badge tone={health === 'ok' ? 'ok' : health === 'down' ? 'bad' : 'muted'}>
            {health === 'ok' ? 'healthy' : health === 'down' ? 'not reachable' : 'checking…'}
          </Badge>
        </dd>
        <dt className="text-fg-muted">Service</dt>
        <dd className="m-0">{cloud ? 'MyShop cloud API' : MODE === 'network-terminal' ? 'MyShop API on the Main PC · PostgreSQL 18 service' : `MyShop API on ${typeof window !== 'undefined' ? window.location.host : '127.0.0.1:3001'} · PostgreSQL 18 service`}</dd>
        {!cloud && (
          <>
            <dt className="text-fg-muted">Logs</dt>
            <dd className="m-0">
              {api?.openLogsFolder ? (
                <Button size="sm" variant="secondary" onClick={() => void api.openLogsFolder?.()}>
                  Open logs folder
                </Button>
              ) : (
                <span className="text-caption text-fg-subtle">Available in the desktop app</span>
              )}
            </dd>
          </>
        )}
      </dl>

      <Card
        title={
          <>
            Software updates{' '}
            <Badge tone={cloud ? view.tone : 'muted'} className="ml-2">
              {cloud ? view.badge : 'Manual updates'}
            </Badge>
          </>
        }
        className="mt-4"
      >
        {!cloud ? (
          <div className="grid gap-2 text-xs text-fg-muted">
            <div>
              Automatic update checks are off in this edition until the separate standalone update channel is ready. MyShop does not
              contact the cloud release feed from this computer.
            </div>
            <div>
              <b className="text-fg">To update:</b> close MyShop POS{edition === 'network' ? ' on every counter and then on the Main PC' : ''}, run the newer{' '}
              <span className="whitespace-nowrap">MyShop-POS-Setup</span> file (for example from a USB stick) and open MyShop again. Your items, sales,
              settings and backups are kept.
            </div>
          </div>
        ) : !desktop ? (
          <div className="text-xs text-fg-muted">{cloud ? 'Updates come with the cloud app; there is nothing to install on this computer.' : 'Update checks run in the installed desktop app.'}</div>
        ) : (
          <div className="grid gap-3.5">
            {view.state === 'none' && (
              <>
                <div className="text-xs text-fg-muted">
                  {checkedAt ? `Last checked today ${checkedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. ` : ''}
                  MyShop checks when the internet is available; it never interrupts selling.
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <Button variant="secondary" disabled={!owner} onClick={() => void api?.checkForUpdates?.()}>
                    Check for update
                  </Button>
                  {!cloud && (
                    <>
                      <Button variant="ghost" disabled>
                        Install from file (USB)…
                      </Button>
                      <Unavailable owner="WP-13">Installing from a USB file is not available yet.</Unavailable>
                    </>
                  )}
                </div>
              </>
            )}
            {view.state === 'checking' && <div className="text-xs text-fg-muted">Checking for updates…</div>}
            {view.state === 'available' && (
              <>
                <div>
                  <b>MyShop {status?.version}</b> <span className="text-xs text-fg-subtle">is available</span>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <Button disabled={!owner} onClick={() => void api?.startUpdateDownload?.()}>
                    Download update
                  </Button>
                  <Button variant="ghost" onClick={() => setStatus(null)}>
                    Remind me later
                  </Button>
                </div>
              </>
            )}
            {view.state === 'downloading' && (
              <>
                <div className="text-xs">
                  Downloading MyShop {status?.version ?? ''} … <b className="tabular-nums">{view.percent}%</b>
                </div>
                <div className="h-2 rounded-full bg-surface-3" role="progressbar" aria-valuenow={view.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Update download">
                  <div className="h-2 rounded-full bg-brand" style={{ width: `${view.percent}%` }} />
                </div>
                <div className="text-xs text-fg-muted">You can keep selling. We will ask before restarting.</div>
              </>
            )}
            {view.state === 'ready' && (
              <>
                <Notice tone="ok">MyShop {status?.version ?? ''} is downloaded. It installs when the app restarts.</Notice>
                <div className="flex flex-wrap gap-2.5">
                  <Button disabled={!owner} onClick={() => void api?.quitAndInstall?.()}>
                    Restart and update now
                  </Button>
                  <Button variant="ghost" onClick={() => toast.info('It installs the next time MyShop starts.')}>
                    At next start
                  </Button>
                </div>
              </>
            )}
            {view.state === 'error' && <Notice tone="warn">{status?.message || 'The update check failed. Try again later.'}</Notice>}
            {!owner && <div className="text-caption text-fg-subtle">Only the owner can install updates.</div>}
          </div>
        )}
      </Card>
      <div className="mt-2 text-xs text-fg-muted">
        Update source:{' '}
        {cloud
          ? 'MyShop cloud release channel.'
          : 'a newer MyShop POS setup file, installed by hand (no automatic checks yet). Data and settings are kept.'}
      </div>

      {!cloud && (
        <Card title="Upgrade edition" className="mt-4">
          <div className="text-xs">
            {edition === 'simple'
              ? 'Move to Shop Network to add counters and per-counter shifts. Your items, pictures, customers, khata and sales are kept. This PC becomes the Main computer.'
              : 'Move to MyShop Cloud to add stores, mobile ordering and access from anywhere. Your data is uploaded with the same export format.'}
            <div className="mt-2 flex items-center gap-2.5">
              <Button size="sm" disabled>
                Upgrade…
              </Button>
              <Unavailable owner={edition === 'simple' ? 'WP-21' : 'WP-04 / WP-12'}>Upgrading from here is not available yet.</Unavailable>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
