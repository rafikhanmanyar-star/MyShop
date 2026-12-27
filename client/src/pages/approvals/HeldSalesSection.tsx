import React, { useCallback, useEffect, useState } from 'react';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import { fmtDateTime, fmtMoney } from '../../components/corrections/correctionText';
import {
  heldSalesApi, shiftsApi, type HeldDeclineAnswer, type HeldSale, type HeldSaleMode, type HeldSalePreview,
} from '../../services/shopApi';

const MODE_TEXT: Record<HeldSaleMode, string> = {
  closed_shift: "counted at that shift's close (in its overage)",
  drawer: 'in an open drawer',
  safe: 'in the safe',
  no_cash: 'no cash taken',
};

/**
 * Held offline sales (owner): sales rung offline whose shift closed before they reached the server. Nothing was
 * booked. The owner reads the evidence, previews what a post would book, and posts each one today — saying where its
 * cash is — or declines one that did not happen. The closed shift's Z is never changed and nothing is backdated; the
 * time it was rung is kept. Resolved ones stay listed with what was decided.
 */
export default function HeldSalesSection() {
  const [rows, setRows] = useState<HeldSale[]>([]);
  const [error, setError] = useState<string | null>(null);
  const version=React.useRef(0);
  const load = useCallback(() => {
    const seq=++version.current;
    heldSalesApi.list('all').then(r=>{
      if(version.current===seq){setRows(r);setError(null)}
    }).catch(e=>{
      if(version.current===seq){setRows([]);setError(e?.message||'Could not load held sales.')}
    });
  }, []);
  useEffect(() => {
    load();
    const t = window.setInterval(load, 30_000);
    return () => {version.current++;window.clearInterval(t)};
  }, [load]);
  const held = rows.filter((r) => r.status === 'held');
  const resolved = rows.filter((r) => r.status !== 'held');
  if (error) return <section aria-label="Held offline sales"><p role="alert">Held offline sales unavailable · {error}</p></section>;
  if (!rows.length) return null;
  return (
    <section aria-label="Held offline sales" className="flex flex-col gap-2 rounded-lg border border-warn bg-warn-soft/40 p-4">
      <h2 className="text-sm font-semibold text-fg">Held offline sales ({held.length})</h2>
      <p className="text-meta text-fg-muted">
        Rung on a till while it was offline; its shift closed before the sale reached the server. Nothing is in the books yet and
        nothing is posted until you decide. Retries from the till never post it twice.
      </p>
      {held.map((h) => <HeldSaleCard key={h.id} h={h} onDone={load} />)}
      {resolved.length > 0 && (
        <details className="mt-1 text-meta">
          <summary className="cursor-pointer font-medium text-fg">Resolved held sales ({resolved.length})</summary>
          <ul className="mt-1 flex flex-col gap-1">
            {resolved.map((h) => <ResolvedRow key={h.id} h={h} />)}
          </ul>
        </details>
      )}
    </section>
  );
}

function ResolvedRow({ h }: { h: HeldSale }) {
  const r = h.resolution ?? {};
  return (
    <li className="rounded border border-border bg-surface-1 p-2" aria-label={`Resolved ${h.saleNumber}`}>
      <b>{h.saleNumber}</b> {fmtMoney(h.grandTotal)} · rung {h.rungAt ? fmtDateTime(h.rungAt) : '—'} ·{' '}
      {h.status === 'posted' ? (
        <>posted {h.resolvedAt ? fmtDateTime(h.resolvedAt) : ''}: cash {MODE_TEXT[r.mode as HeldSaleMode] ?? r.mode}{r.note ? ` (${r.note})` : ''}</>
      ) : (
        <>
          <b>declined</b> {h.resolvedAt ? fmtDateTime(h.resolvedAt) : ''}: you confirmed the goods were not taken and no cash was kept
          {r.overageNotThisSale ? `; the closed shift's ${fmtMoney(r.overageAtDecline ?? 0)} overage is not from it and stays unexplained` : ''}. Nothing was booked.
        </>
      )}{' '}
      · reason: {r.reason ?? '—'} · sent {h.attempts}×
    </li>
  );
}

function PreviewPanel({ p, cash }: { p: HeldSalePreview; cash: number }) {
  const cashDelta = Math.round((p.cashOnHand.after - p.cashOnHand.before) * 100) / 100;
  return (
    <div className="mt-2 rounded border border-border bg-surface-2 p-2 text-meta" aria-label="Preview of this post">
      <div className="font-medium text-fg">Preview — nothing is booked until you press Post today</div>
      <table className="mt-1 w-full tabular-nums">
        <thead><tr className="text-left text-fg-muted"><th>Journal</th><th>Account</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr></thead>
        <tbody>
          {p.lines.map((l, i) => (
            <tr key={i}><td>{l.source === 'HeldSale' ? 'Overage to sales' : 'Sale'}</td><td>{l.code} {l.account}</td><td className="text-right">{l.debit ? fmtMoney(l.debit) : ''}</td><td className="text-right">{l.credit ? fmtMoney(l.credit) : ''}</td></tr>
          ))}
        </tbody>
      </table>
      <ul className="mt-1">
        <li>Cash on Hand: {fmtMoney(p.cashOnHand.before)} → {fmtMoney(p.cashOnHand.after)} ({cashDelta === 0 ? 'unchanged' : `${cashDelta > 0 ? '+' : ''}${fmtMoney(cashDelta)}`})
          {p.storedCash.before !== null && ` · stored balance ${fmtMoney(p.storedCash.before)} → ${fmtMoney(p.storedCash.after ?? 0)}`}</li>
        {p.cashInSafe && p.cashInSafe.after !== p.cashInSafe.before && (
          <li>Cash in Safe: {fmtMoney(p.cashInSafe.before)} → {fmtMoney(p.cashInSafe.after)} (+{fmtMoney(Math.round((p.cashInSafe.after - p.cashInSafe.before) * 100) / 100)})</li>
        )}
        {p.stock.map((s) => <li key={s.productId}>Stock of {s.name}: {s.before} → {s.after}</li>)}
        {p.drawer ? <li>Drawer of {p.drawer.cashier ?? 'cashier'} on {p.drawer.terminal ?? 'a counter'}: expected cash +{fmtMoney(p.drawer.cashIn)}</li> : cash > 0 && <li>No drawer's expected cash changes.</li>}
        {p.closedShift && (
          <li>Closed shift: unexplained overage {fmtMoney(p.closedShift.overageBefore)} → {fmtMoney(p.closedShift.overageAfter)} · its Z report {p.closedShift.zUnchanged ? 'unchanged' : 'WOULD CHANGE'}</li>
        )}
      </ul>
    </div>
  );
}

function HeldSaleCard({ h, onDone }: { h: HeldSale; onDone: () => void }) {
  const sh = h.requestedShift;
  const overage = sh?.status === 'closed' ? sh.overageAvailable : 0;
  const overageOk = !!sh && sh.status === 'closed' && overage + 0.005 >= h.cashAmount && h.cashAmount > 0;
  const [mode, setMode] = useState<HeldSaleMode | ''>('');
  const [shiftId, setShiftId] = useState('');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ key: string; p: HeldSalePreview } | null>(null);
  const [goods, setGoods] = useState<HeldDeclineAnswer | ''>('');
  const [cashKept, setCashKept] = useState<HeldDeclineAnswer | ''>('');
  const [overageNotThis, setOverageNotThis] = useState(false);
  useEffect(() => {
    shiftsApi.list({ status: 'open' }).then((r: any) => setOpen((Array.isArray(r) ? r : r?.data ?? []).filter((s: any) => s.status === 'open'))).catch(() => setOpen([]));
  }, []);
  const key = `${mode}|${shiftId}|${note.trim()}`;
  const reasonOk = reason.trim().length >= 5;
  const choiceOk = !!mode && (mode !== 'drawer' || !!shiftId) && (mode !== 'safe' || note.trim().length >= 5);
  const previewed = preview?.key === key;
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      after?.();
    } catch (e: any) {
      setMsg(e?.message || e?.error || 'Not done.');
    } finally {
      setBusy(false);
    }
  };
  const body = () => ({ mode: mode as HeldSaleMode, shiftId: mode === 'drawer' ? shiftId : undefined, note: mode === 'safe' ? note : undefined });
  const happened = goods === 'yes' || cashKept === 'yes';
  const notKnown = goods === 'unknown' || cashKept === 'unknown';
  const declineOk = reasonOk && goods === 'no' && cashKept === 'no' && (overage <= 0.005 || h.cashAmount <= 0 || overageNotThis);
  return (
    <article className="rounded-md border border-border bg-surface-1 p-3" aria-label={`Held sale ${h.saleNumber}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <b className="text-sm text-fg">{h.saleNumber}</b>
        <span className="tabular-nums text-sm">{fmtMoney(h.grandTotal)} · cash {fmtMoney(h.cashAmount)}</span>
      </div>
      <div className="text-caption text-fg-muted">
        Rung {h.rungAt ? fmtDateTime(h.rungAt) : '—'} by {h.cashier ?? 'a cashier'} · reached the server {fmtDateTime(h.firstSeenAt)} · sent {h.attempts}×
        {h.everPosted ? ` · already posted as sale ${h.everPosted.saleId}` : ' · never posted'}
      </div>
      <ul className="mt-1 text-meta">
        {h.items.map((i) => <li key={i.productId}>{i.quantity} × {i.name} @ {fmtMoney(i.unitPrice)} = {fmtMoney(i.subtotal)}</li>)}
      </ul>
      <div className="text-meta text-fg-muted">Paid: {h.tenders.map((t) => `${t.method} ${fmtMoney(t.amount)}`).join(', ') || '—'} · held because: {h.reason}</div>
      {sh && (
        <div className="mt-1 text-meta">
          {sh.inferred ? 'The till sent it without its shift; it was rung while this shift was open (same cashier and counter): ' : 'Rung in '}the shift of <b>{sh.cashier}</b> on {sh.terminal ?? 'a counter'} (opened {fmtDateTime(sh.openedAt)}, {sh.status === 'closed' ? `closed ${fmtDateTime(sh.closedAt!)}` : sh.status}).
          {sh.status === 'closed' && (
            <> At close: expected {fmtMoney(sh.expectedAtClose ?? 0)}, counted {fmtMoney(sh.countedAtClose ?? 0)}, variance {fmtMoney(sh.varianceAtClose ?? 0)}; overage not yet explained {fmtMoney(overage)}. That Z stays as it is.</>
          )}
        </div>
      )}

      <fieldset className="mt-2 flex flex-col gap-1 text-meta" disabled={busy}>
        <legend className="font-medium text-fg">Post it — where is this sale's cash now?</legend>
        {h.cashAmount > 0 ? (
          <>
            <label><input type="radio" name={`m-${h.id}`} disabled={!overageOk} checked={mode === 'closed_shift'} onChange={() => setMode('closed_shift')} /> It was counted at that shift's close (in its overage){!overageOk ? ' — not possible: the overage is smaller than the cash' : ''}</label>
            <label><input type="radio" name={`m-${h.id}`} checked={mode === 'drawer'} onChange={() => setMode('drawer')} /> It is in an open drawer:</label>
            {mode === 'drawer' && (
              <select className="input" value={shiftId} onChange={(e) => setShiftId(e.target.value)} aria-label="Open drawer">
                <option value="">Choose the drawer…</option>
                {open.map((s) => <option key={s.id} value={s.id}>{`Drawer of ${s.cashier_name || 'cashier'} · ${s.terminal_name || 'counter'}`}</option>)}
              </select>
            )}
            <label><input type="radio" name={`m-${h.id}`} checked={mode === 'safe'} onChange={() => setMode('safe')} /> It is in the safe (not counter cash):</label>
            {mode === 'safe' && <input className="input" aria-label="Safe note" placeholder="Note, e.g. taken to the safe at close" value={note} onChange={(e) => setNote(e.target.value)} />}
          </>
        ) : (
          <label><input type="radio" name={`m-${h.id}`} checked={mode === 'no_cash'} onChange={() => setMode('no_cash')} /> No cash was taken (post it)</label>
        )}
      </fieldset>
      <div className="mt-1 flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={!choiceOk || busy}
          onClick={() => void act(async () => setPreview({ key, p: await heldSalesApi.preview(h.id, body()) }))}>
          Preview
        </Button>
      </div>
      {previewed && preview && <PreviewPanel p={preview.p} cash={h.cashAmount} />}

      <input className="input mt-2 w-full text-meta" aria-label="Reason" placeholder="Reason (required, for a post or a decline)" value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={!choiceOk || !previewed || !reasonOk || busy}
          onClick={() => void act(() => heldSalesApi.post(h.id, { ...body(), reason }), onDone)}>
          Post today
        </Button>
        {!previewed && choiceOk && <span className="text-caption text-fg-muted">Preview first.</span>}
        <Badge tone="warn">Held · nothing in the books</Badge>
      </div>

      <fieldset className="mt-3 flex flex-col gap-1 border-t border-border pt-2 text-meta" disabled={busy}>
        <legend className="font-medium text-fg">Or decline it — only if the sale did not happen</legend>
        <p className="text-fg-muted">
          Declining books nothing: no sale, no stock change, no cash. Stock stays as if the goods are on the shelf, and any cash from it would stay
          unexplained. So a sale whose goods left the shop, or whose cash is in the shop, cannot be declined: post it.
        </p>
        <div>Did the customer take the goods?{' '}
          {(['yes', 'no', 'unknown'] as const).map((v) => (
            <label key={v} className="mr-2"><input type="radio" name={`g-${h.id}`} checked={goods === v} onChange={() => setGoods(v)} /> {v === 'unknown' ? "Don't know" : v === 'yes' ? 'Yes' : 'No, still in the shop'}</label>
          ))}
        </div>
        <div>Is any cash from this sale in the shop (a drawer, the closed shift's count, the safe)?{' '}
          {(['yes', 'no', 'unknown'] as const).map((v) => (
            <label key={v} className="mr-2"><input type="radio" name={`c-${h.id}`} checked={cashKept === v} onChange={() => setCashKept(v)} /> {v === 'unknown' ? "Don't know" : v === 'yes' ? 'Yes' : 'No (never taken, or given back)'}</label>
          ))}
        </div>
        {h.cashAmount > 0 && overage > 0.005 && (
          <label><input type="checkbox" checked={overageNotThis} onChange={(e) => setOverageNotThis(e.target.checked)} /> The closed shift's {fmtMoney(overage)} overage is <b>not</b> from this sale (it stays unexplained)</label>
        )}
        {happened && <p role="status" className="text-danger">This sale happened: post it above and say where its cash is. It cannot be declined.</p>}
        {!happened && notKnown && <p role="status" className="text-warn">Find out first. It stays held (nothing booked) until you decide.</p>}
      </fieldset>
      <div className="mt-1">
        <Button size="sm" variant="secondary" disabled={!declineOk || busy}
          onClick={() => void act(() => heldSalesApi.decline(h.id, { reason, goodsTaken: goods as HeldDeclineAnswer, cashKept: cashKept as HeldDeclineAnswer, overageNotThisSale: overageNotThis }), onDone)}>
          Decline (not posted)
        </Button>
      </div>
      {msg && <p role="alert" className="mt-1 text-meta text-danger">{msg}</p>}
    </article>
  );
}
