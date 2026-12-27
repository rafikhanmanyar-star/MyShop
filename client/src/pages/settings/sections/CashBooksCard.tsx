/**
 * Settings › Accounting › Cash in the books (owner direction 2026-09-29). The counted float of each day is never
 * posted; instead the owner records the shop's opening cash once (a new shop), or reconciles the books to a count of
 * the drawer and the safe (an existing shop): the preview shows the books, the count, the difference, the offsetting
 * account and the journal lines, and nothing is posted until the owner confirms that preview with a reason.
 * Owner-only on the server; an accountant sees the balances.
 */
import React, { useEffect, useState } from 'react';
import Card from '../../../components/ui/Card';
import Button from '../../../components/ui/Button';
import { shopApi, type CashBooks, type CashReconciliationPreview } from '../../../services/shopApi';
import { showAppToast } from '../../../utils/appToast';
import { Field } from '../SettingsKit';
import { IS_STANDALONE } from '../../../config/edition';

const fmt = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const errText = (e: any) => e?.error || e?.message || 'Not saved.';

export default function CashBooksCard({ isOwner }: { isOwner: boolean }) {
  const [books, setBooks] = useState<CashBooks | null>(null);
  const [drawer, setDrawer] = useState('');
  const [safe, setSafe] = useState('');
  const [note, setNote] = useState('');
  const [backupRef, setBackupRef] = useState('');
  const [offset, setOffset] = useState<'opening_equity' | 'over_short'>('opening_equity');
  const [preview, setPreview] = useState<CashReconciliationPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () => shopApi.getCashBooks().then(setBooks).catch(() => setError('Could not load cash in the books.'));
  useEffect(() => { void load(); }, []);
  useEffect(() => setPreview(null), [drawer, safe, offset]);

  const amounts = () => ({ d: Number(drawer || 0), s: Number(safe || 0) });

  async function recordOpening() {
    setError(null);
    const { d, s } = amounts();
    setBusy(true);
    try {
      await shopApi.recordOpeningCash({ drawer: d, safe: s, note: note.trim() });
      showAppToast('Opening cash recorded in the books.', 'success');
      setDrawer(''); setSafe(''); setNote('');
      await load();
    } catch (e: any) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function runPreview() {
    setError(null);
    const { d, s } = amounts();
    setBusy(true);
    try {
      setPreview(await shopApi.previewCashReconciliation({ countedDrawer: d, countedSafe: s, offset }));
    } catch (e: any) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!preview) return;
    setError(null);
    setBusy(true);
    try {
      await shopApi.confirmCashReconciliation({ countedDrawer: preview.counted.drawer, countedSafe: preview.counted.safe, offset, previewHash: preview.previewHash, reason: note.trim(), ...(IS_STANDALONE ? {} : { backupReference: backupRef.trim() }) });
      showAppToast('Cash reconciled with the books.', 'success');
      setPreview(null); setDrawer(''); setSafe(''); setNote('');
      await load();
    } catch (e: any) {
      if (e?.code === 'PREVIEW_STALE' && e?.data?.preview) setPreview(e.data.preview);
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const drawerBooks = books ? books.books.drawer.reduce((s, a) => s + a.balance, 0) : 0;
  const opening = !!books?.openingBalanceAvailable;

  return (
    <Card title="Cash in the books" subtitle="The drawer and the safe as the accounts show them" data-testid="cash-books-card">
      {!books ? (
        <div className="text-sm text-fg-subtle">{error ?? 'Loading…'}</div>
      ) : (
        <div className="grid gap-3 text-sm">
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
            <dt className="text-fg-muted">Drawer cash (Cash on Hand)</dt><dd className="text-right tabular-nums" data-testid="books-drawer">{fmt(drawerBooks)}</dd>
            <dt className="text-fg-muted">Cash in Safe</dt><dd className="text-right tabular-nums" data-testid="books-safe">{fmt(books.books.safe.balance)}</dd>
          </dl>
          <p className="text-caption text-fg-muted">
            A day&rsquo;s opening count checks the drawer; it is not posted. {books.openingBalance.recorded
              ? `Opening cash recorded: drawer ${fmt(books.openingBalance.drawer ?? 0)}, safe ${fmt(books.openingBalance.safe ?? 0)}.`
              : opening ? 'Record the cash this shop starts with once.' : 'If the books do not match what you count, reconcile them.'}
          </p>
          {isOwner && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label={opening ? 'Cash in the drawer' : 'Counted in the drawer'} htmlFor="cash-drawer">
                  <input id="cash-drawer" className="input tabular-nums" value={drawer} onChange={(e) => setDrawer(e.target.value)} inputMode="decimal" />
                </Field>
                <Field label={opening ? 'Cash in the safe' : 'Counted in the safe'} htmlFor="cash-safe">
                  <input id="cash-safe" className="input tabular-nums" value={safe} onChange={(e) => setSafe(e.target.value)} inputMode="decimal" />
                </Field>
              </div>
              {!opening && (
                <div className="grid gap-1.5" role="radiogroup" aria-label="Offsetting account">
                  <label className="flex items-center gap-2"><input type="radio" checked={offset === 'opening_equity'} onChange={() => setOffset('opening_equity')} /> Difference to Opening Balance Equity (not profit)</label>
                  <label className="flex items-center gap-2"><input type="radio" checked={offset === 'over_short'} onChange={() => setOffset('over_short')} /> Difference to Cash Overage / Shortage (this period&rsquo;s profit)</label>
                </div>
              )}
              <Field label={opening ? 'Note (optional)' : 'Reason'} htmlFor="cash-note">
                <input id="cash-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
              </Field>
              {preview && (
                <div className="rounded-md border border-border p-3" data-testid="cash-recon-preview">
                  <table className="w-full text-caption tabular-nums">
                    <thead><tr className="text-fg-muted"><th className="text-left font-normal"></th><th className="text-right font-normal">Books</th><th className="text-right font-normal">Counted</th><th className="text-right font-normal">Difference</th></tr></thead>
                    <tbody>
                      <tr><td>Drawer</td><td className="text-right">{fmt(preview.books.drawer)}</td><td className="text-right">{fmt(preview.counted.drawer)}</td><td className="text-right">{fmt(preview.difference.drawer)}</td></tr>
                      <tr><td>Safe</td><td className="text-right">{fmt(preview.books.safe)}</td><td className="text-right">{fmt(preview.counted.safe)}</td><td className="text-right">{fmt(preview.difference.safe)}</td></tr>
                    </tbody>
                  </table>
                  <p className="mt-2 text-caption text-fg-muted">Last close left {fmt(preview.source.lastCloseLeftInDrawer)} in the drawer{preview.source.lastClose.length > 1 ? ` (${preview.source.lastClose.length} counters)` : ''}.</p>
                  {preview.nothingToPost ? (
                    <p className="mt-2">The books already match this count.</p>
                  ) : (
                    <ul className="mt-2 grid gap-0.5 text-caption tabular-nums" aria-label="Journal to post">
                      {preview.lines.map((l) => (
                        <li key={l.code} className="flex justify-between gap-3"><span>{l.code} {l.name}</span><span>{l.debit ? `Dr ${fmt(l.debit)}` : `Cr ${fmt(l.credit)}`}</span></li>
                      ))}
                    </ul>
                  )}
                  {preview.openDrawers > 0 && <p role="alert" className="mt-2 text-danger">Close every open drawer first: its count is not final.</p>}
                  {!preview.nothingToPost && (IS_STANDALONE ? (
                    <p className="mt-2 text-caption text-fg-muted">A backup of this shop's data is taken first; if it fails, nothing is posted.</p>
                  ) : (
                    <div className="mt-2"><Field label="Backup taken before this reconciliation (reference)" htmlFor="cash-backup-ref"><input id="cash-backup-ref" className="input" value={backupRef} onChange={(e) => setBackupRef(e.target.value)} maxLength={200} /></Field></div>
                  ))}
                </div>
              )}
              {error && <p role="alert" className="text-danger">{error}</p>}
              <div className="flex justify-end gap-2">
                {opening ? (
                  <Button onClick={() => void recordOpening()} loading={busy} disabled={!drawer && !safe}>Record opening cash</Button>
                ) : preview && !preview.nothingToPost ? (
                  <Button onClick={() => void confirm()} loading={busy} disabled={note.trim().length < 5 || preview.openDrawers > 0 || (!IS_STANDALONE && backupRef.trim().length < 3)}>Post this reconciliation</Button>
                ) : (
                  <Button variant="secondary" onClick={() => void runPreview()} loading={busy} disabled={!drawer && !safe}>Preview reconciliation</Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
