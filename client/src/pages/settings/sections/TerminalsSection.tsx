import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useConfirm } from '../../../components/ui/ConfirmDialog';
import { useToast } from '../../../components/ui/Toast';
import { MODE, hasFeature } from '../../../config/edition';
import { lanApi, seenLabel, type LanInfo, type PairRequest, type Terminal } from '../../../services/lanApi';
import { Notice, SectionHeading, Unavailable } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';

/**
 * Terminals & network (prototype `terminals`).
 * - Shop Network (WP-05): this Main PC's name/addresses/firewall, counters waiting for approval (by the 6-character
 *   code on the counter's screen), the counters list with online/last seen/address/version, rename and revoke.
 * - Simple: one PC; nothing to pair. Cloud: unchanged (terminals on the Multi-Store page).
 */
export default function TerminalsSection({ edition, role, label }: SectionProps) {
  if (edition === 'network') return <NetworkTerminals label={label} owner={role === 'admin'} />;
  const cloud = edition === 'cloud';
  return (
    <div className="max-w-[820px]">
      <SectionHeading>{label}</SectionHeading>
      <Card title={cloud ? 'Terminals' : 'Counters on this network'}>
        <div className="grid gap-3">
          <div className="text-sm text-fg-muted">
            {cloud
              ? 'Pair tills, see which are online and revoke one that is lost or replaced — the same terminal screen as Shop Network.'
              : 'Simple POS runs on this PC only; there are no counters to pair. A shop with several counters uses Shop Network.'}
          </div>
          {cloud ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button disabled>+ Pair a terminal</Button>
              <Unavailable owner="WP-05">Not available yet: terminals cannot be paired from Settings in this version.</Unavailable>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button disabled>Move to Shop Network…</Button>
              <Unavailable owner="WP-21">Moving to Shop Network from here is not available yet.</Unavailable>
            </div>
          )}
          {cloud && hasFeature('multiStore') && (
            <Notice>
              Until then, terminals are managed on the{' '}
              <Link to="/multi-store" className="font-semibold underline">
                Multi-Store
              </Link>{' '}
              page.
            </Notice>
          )}
        </div>
      </Card>
    </div>
  );
}

function NetworkTerminals({ label, owner }: { label: string; owner: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [requests, setRequests] = useState<PairRequest[]>([]);
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [r, t] = await Promise.all([lanApi.requests(), lanApi.terminals()]);
      setRequests(r);
      setTerminals(t);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'The Main computer did not answer.');
    }
  }, []);
  useEffect(() => {
    if (!owner) return;
    void load();
    void lanApi.info().then(setInfo).catch(() => setInfo(null));
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [load, owner]);

  if (!owner) {
    return (
      <div className="max-w-[900px]">
        <SectionHeading>{label}</SectionHeading>
        <Notice>Only the owner can pair and manage counters.</Notice>
      </div>
    );
  }

  const counters = terminals.filter((t) => !t.isMain && !t.revokedAt);
  const online = counters.filter((t) => t.online).length;
  const nextName = `Counter ${terminals.filter((t) => !t.revokedAt).length + 1}`;
  const privateNet = info?.profiles.some((p) => /private/i.test(p.category));
  const publicNet = info?.profiles.some((p) => /public/i.test(p.category));

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(done);
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'Not done. Try again.');
    } finally {
      setBusy(null);
    }
  };
  const saveName = (t: Terminal) => {
    const n = (editing?.name ?? '').trim();
    setEditing(null);
    if (n && n !== t.name) void act(`rn-${t.id}`, () => lanApi.rename(t.id, n), `Renamed to ${n}`);
  };
  const revoke = async (t: Terminal) => {
    const ok = await confirm({
      title: `Remove ${t.name}?`,
      body: 'It stops selling at once (its next checkout is refused) and must be approved again to come back.',
      confirmLabel: 'Remove counter',
      tone: 'danger',
    });
    if (ok) void act(`rv-${t.id}`, () => lanApi.revoke(t.id), `${t.name} removed`);
  };

  return (
    <div className="max-w-[980px]">
      <SectionHeading>{label}</SectionHeading>
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="This PC" value={MODE === 'network-terminal' ? 'Counter' : 'Main computer'} hint={info ? `${info.hostname} · ${info.addresses.join(', ') || 'no network address'} · port ${info.port}` : '…'} />
        <Stat
          label="Firewall"
          value={
            info?.firewall === 'allowed' ? <><Badge tone="ok">Allowed</Badge> private network</> : info?.firewall === 'missing' ? <><Badge tone="bad">Blocked</Badge> rule missing</> : <Badge tone="muted">Unknown</Badge>
          }
          hint={
            info?.firewall === 'missing'
              ? 'Repair installation (start screen) adds the rule again.'
              : publicNet
                ? 'This network is set to Public: counters cannot connect. In Windows, set it to Private.'
                : privateNet
                  ? `${info?.profiles.map((p) => p.name).join(', ')} is set to Private ✓`
                  : ' '
          }
        />
        <Stat label="Counters online" value={`${online} / ${counters.length}`} hint={counters.filter((t) => !t.online).map((t) => `${t.name}: ${seenLabel(t)}`).join(' · ') || ' '} />
      </div>
      {error && <Notice tone="warn" className="mt-3">{error}</Notice>}

      <Card title={<>Waiting for approval {requests.length > 0 && <Badge tone="warn" className="ml-1.5">{requests.length}</Badge>}</>} className="mt-4">
        {requests.length === 0 ? (
          <div className="text-sm text-fg-muted">
            No counter is waiting. On the new counter PC, install MyShop POS, choose <b>Shop Network › Counter terminal</b> and type this computer’s address
            {info?.addresses[0] ? <> (<b className="tabular-nums">{info.addresses[0]}</b>)</> : null}. Its request appears here with a code.
          </div>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {requests.map((r) => (
                <tr key={r.id} className="border-t border-border first:border-0">
                  <td className="py-2.5 pr-3">
                    <b>{r.deviceName}</b>{' '}
                    <span className="text-caption text-fg-subtle">
                      {r.ip ?? ''}{r.appVersion ? ` · MyShop ${r.appVersion}` : ''}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono text-base tracking-[0.2em]" aria-label="Code shown on the counter">{r.code}</td>
                  <td className="py-2.5 text-right">
                    <div className="inline-flex flex-wrap items-center justify-end gap-2">
                      <input
                        aria-label="Name for this counter"
                        className="input w-[160px]"
                        value={names[r.id] ?? nextName}
                        onChange={(e) => setNames((n) => ({ ...n, [r.id]: e.target.value }))}
                      />
                      <Button size="sm" loading={busy === `ap-${r.id}`} onClick={() => void act(`ap-${r.id}`, () => lanApi.approve(r.id, (names[r.id] ?? nextName).trim()), `${(names[r.id] ?? nextName).trim()} approved`)}>
                        Approve
                      </Button>
                      <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act(`rj-${r.id}`, () => lanApi.reject(r.id), `${r.deviceName} rejected`)}>
                        Reject
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="mt-2 text-caption text-fg-subtle">Approve only a code you can see on the counter’s own screen.</div>
      </Card>

      <Card title="Counters" className="mt-4">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-caption text-fg-muted">
              <th className="py-1.5 font-medium">Name</th>
              <th className="py-1.5 font-medium">Address</th>
              <th className="py-1.5 font-medium">Version</th>
              <th className="py-1.5 font-medium">Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {terminals.filter((t) => !t.revokedAt).map((t) => (
              <tr key={t.id} className="border-t border-border">
                <td className="py-2">
                  {editing?.id === t.id ? (
                    <input
                      aria-label={`New name for ${t.name}`}
                      className="input w-[180px]"
                      autoFocus
                      value={editing.name}
                      onChange={(e) => setEditing({ id: t.id, name: e.target.value })}
                      onKeyDown={(e) => { if (e.key === 'Enter') saveName(t); if (e.key === 'Escape') setEditing(null); }}
                      onBlur={() => saveName(t)}
                    />
                  ) : (
                    <>{t.name}{t.isMain ? ' (Main)' : ''}</>
                  )}
                </td>
                <td className="py-2 tabular-nums">{t.isMain ? info?.addresses[0] ?? '—' : t.ip?.replace(/^::ffff:/, '') ?? '—'}</td>
                <td className="py-2 tabular-nums">{t.appVersion ?? '—'}</td>
                <td className="py-2"><Badge tone={t.isMain || t.online ? 'ok' : t.lastSeenAt ? 'bad' : 'muted'}>{seenLabel(t)}</Badge></td>
                <td className="py-2 text-right">
                  <Button size="sm" variant="ghost" disabled={!!busy || editing?.id === t.id} onClick={() => setEditing({ id: t.id, name: t.name })}>Rename</Button>
                  {!t.isMain && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void revoke(t)}>Revoke</Button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="mt-4 rounded-lg border border-dashed border-border p-3">
        <b>Change how this PC is used</b>
        <div className="text-sm text-fg-muted">Switch to Simple POS (turns off the network) or make another PC the Main computer. Requires the owner password and a fresh backup.</div>
        <div className="mt-2 flex items-center gap-2.5">
          <Button size="sm" disabled>Change…</Button>
          <Unavailable owner="WP-21">Not available yet.</Unavailable>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface-1 p-3">
      <div className="text-caption text-fg-muted">{label}</div>
      <div className="mt-0.5 font-semibold">{value}</div>
      <div className="mt-0.5 text-caption text-fg-subtle">{hint}</div>
    </div>
  );
}
