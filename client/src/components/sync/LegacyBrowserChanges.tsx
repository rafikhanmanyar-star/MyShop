import React, { useCallback, useEffect, useState } from 'react';
import Drawer from '../ui/Drawer';
import Button from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { useAuth } from '../../context/AuthContext';
import {
  checkLegacyChanges, downloadLegacyChanges, listLegacyChanges, removeLegacyChange, sendLegacyChange,
  type LegacyChange, type LegacyCheck,
} from '../../offline/legacyBrowserChanges';

const money = (v: number | null) => (v == null ? '' : ` Rs ${v.toLocaleString('en-US')}`);
const FOUND_TEXT: Record<LegacyCheck['found'], string> = {
  yes: 'Already in the books',
  possible: 'Something similar is in the books',
  no: 'Not in the books',
  unknown: 'Could not check',
};

/**
 * Simple / Network: changes an older version left in this browser, not in the books. Listed until the owner acts;
 * this version never sends them by itself. Owner actions, one at a time: check the books, send once, download a copy,
 * remove from this browser. A cashier sees them and is told the owner decides.
 */
export default function LegacyBrowserChanges() {
  const [items, setItems] = useState<LegacyChange[]>([]);
  const [checks, setChecks] = useState<Record<string, LegacyCheck>>({});
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Record<string, string>>({});
  const confirm = useConfirm();
  const { user } = useAuth();
  const isOwner = user?.role === 'admin';
  const load = useCallback(() => {
    listLegacyChanges().then(setItems).catch(() => setItems([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (items.length === 0) return null;

  const check = async () => {
    setBusy('check');
    try { setChecks(await checkLegacyChanges(items)); } catch (e: any) { setMsg({ all: `Could not check the books: ${e?.error ?? e?.message ?? ''}` }); } finally { setBusy(null); }
  };
  const send = async (i: LegacyChange) => {
    const c = checks[i.key];
    if (!c) return;
    if (c.found === 'yes') return;
    if (c.found === 'possible') {
      const ok = await confirm({ title: 'Send it anyway?', body: `${i.label}: ${c.detail}. Sending may enter it twice.`, confirmLabel: 'Send once', tone: 'danger' });
      if (!ok) return;
    }
    setBusy(i.key);
    try {
      await sendLegacyChange(i);
      setMsg((m) => ({ ...m, [i.key]: 'Recorded by the server; removed from this browser.' }));
      load();
    } catch (e: any) {
      setMsg((m) => ({ ...m, [i.key]: `Not recorded: ${e?.error ?? e?.message ?? 'refused'}. It stays here.` }));
    } finally { setBusy(null); }
  };
  const remove = async (i: LegacyChange) => {
    const c = checks[i.key];
    const ok = await confirm({
      title: 'Remove from this browser?',
      body: `${i.label}${money(i.amount)} — ${c ? FOUND_TEXT[c.found] : 'not checked against the books'}. Removing deletes the only copy in this browser. Download a copy first if you may need it.`,
      confirmLabel: 'Remove', tone: 'danger',
    });
    if (!ok) return;
    await removeLegacyChange(i);
    load();
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="rounded-[6px] bg-danger-soft px-2 py-0.5 text-tiny font-semibold text-danger">
        {items.length} stored only in this browser
      </button>
      <Drawer open={open} onClose={() => setOpen(false)} title="Stored only in this browser — not in the books">
        <p className="mb-3 text-meta text-fg-muted">
          An older version of MyShop kept these changes in this browser when it could not reach the server. They are <b>not</b> in the
          books. This version never sends them by itself. {isOwner ? 'Check them against the books, then send each one once, or remove it.' : 'The owner decides what happens to them.'}
        </p>
        <div className="mb-3 flex flex-wrap gap-2">
          {isOwner && <Button size="sm" disabled={busy !== null} onClick={() => void check()}>Check the books</Button>}
          <Button size="sm" variant="secondary" onClick={() => downloadLegacyChanges(items)}>Download a copy</Button>
        </div>
        {msg.all && <p role="alert" className="mb-2 text-meta text-danger">{msg.all}</p>}
        <ul className="flex flex-col gap-2.5">
          {items.map((i) => {
            const c = checks[i.key];
            return (
              <li key={i.key} className="rounded-md border border-border bg-surface-1 px-3 py-2.5" aria-label={i.label}>
                <b className="block text-sm text-fg">{i.label}{money(i.amount)}</b>
                <p className="text-caption text-fg-subtle">
                  Saved in this browser {i.createdAt ? new Date(i.createdAt).toLocaleString('en-GB') : ''} · {i.status ?? 'pending'}
                  {i.lastError ? ` · last answer: ${i.lastError}` : ''}
                </p>
                {c && <p className={`mt-0.5 text-meta ${c.found === 'no' ? 'text-warn' : 'text-fg'}`}>{FOUND_TEXT[c.found]}{c.detail ? `: ${c.detail}` : ''}</p>}
                {msg[i.key] && <p role="status" className="mt-0.5 text-meta">{msg[i.key]}</p>}
                {isOwner && (
                  <div className="mt-2 flex gap-2">
                    <Button size="sm" disabled={!c || c.found === 'yes' || c.found === 'unknown' || busy !== null} onClick={() => void send(i)}>Send once</Button>
                    <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void remove(i)}>Remove from this browser…</Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Drawer>
    </>
  );
}
