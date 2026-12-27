/**
 * MyShop migration package (1.2.9-uat) — Settings > Data import / export.
 *   Export (owner, every edition): the SKUs, their pictures, quantities, costs and batches of THIS shop, as one .zip.
 *   Import (owner, Simple / Network main PC only): Preview first (nothing is written), then decisions for the lines that need one, then
 *   "Back up and post". The server backs up the database AND the pictures, writes everything in one transaction and reconciles it to the
 *   last decimal; any difference undoes the whole posting. The same package can never be posted twice.
 */
import React, { useEffect, useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import { useConfirm } from '../../../components/ui/ConfirmDialog';
import { useToast } from '../../../components/ui/Toast';
import { isCloud } from '../../../config/edition';
import {
  downloadMigrationPackage, getMigrationPackage, listMigrationPackages, postMigrationPackage, previewMigrationPackage, saveBlob,
  type Finding, type MigrationAnalysis, type MigrationDecisions, type MigrationPostResult, type PostedPackage, type ReconciliationReport,
} from '../../../services/migrationPackage';
import { Notice } from '../SettingsKit';

const when = (iso: string) => String(iso).slice(0, 16).replace('T', ' ');
/** Findings settled by an acknowledgement (not by a decision of their own). */
const ACK_CODES = new Set(['BATCH_REBUILD', 'NEGATIVE_STOCK', 'DUPLICATE_BARCODE']);
const rowKey = (f: Finding) => `${(f.sku ?? '').toLowerCase()}|${(f.warehouse ?? '').toLowerCase()}`;

export function MigrationExport() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      toast.success(`Migration package ready: ${await downloadMigrationPackage()}`);
    } catch (e: any) {
      toast.error(e?.error || e?.message || 'The migration package could not be made.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-1" data-testid="migration-export">
      <Button variant="secondary" loading={busy} onClick={() => void run()}>Export MyShop Migration Package</Button>
      <span className="text-caption text-fg-subtle">All items with their pictures, current stock, costs and batches, in one .zip, to move to another MyShop. Nothing in this shop changes.</span>
    </div>
  );
}

type Decisions = {
  stock: Record<string, 'import' | 'exclude'>;
  master: Record<string, boolean>;
  store: Record<string, string>; // package store code -> destination store id | 'create'
  ack: boolean;
  /** The exact acknowledgements (key from the preview) the owner has ticked. */
  acks: Record<string, boolean>;
};

export function MigrationImport() {
  const toast = useToast();
  const confirm = useConfirm();
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState<'preview' | 'post' | null>(null);
  const [error, setError] = useState<{ message: string; items?: string[] } | null>(null);
  const [pv, setPv] = useState<{ stagingId: string; analysis: MigrationAnalysis } | null>(null);
  const [dec, setDec] = useState<Decisions>({ stock: {}, master: {}, store: {}, ack: false, acks: {} });
  const [done, setDone] = useState<MigrationPostResult | null>(null);
  const [history, setHistory] = useState<PostedPackage[]>([]);
  const cloud = isCloud();

  const loadHistory = () => { if (!cloud) listMigrationPackages().then(setHistory).catch(() => undefined); };
  useEffect(loadHistory, [cloud, done]);
  if (cloud) return null; // Cloud only creates the package; it is imported on the shop PC.

  const fail = (e: any) => setError({ message: e?.error || e?.message || 'The request failed.', items: e?.data?.items ?? e?.data?.problems });

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy('preview'); setError(null); setDone(null); setPv(null);
    try {
      const r = await previewMigrationPackage(file);
      setPv(r);
      setDec({ stock: {}, master: {}, store: Object.fromEntries(r.analysis.warehouses.map((w) => [w.code, w.suggested.mode === 'map' ? w.suggested.warehouseId : 'create'])), ack: false, acks: {} });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const a = pv?.analysis;
  const reviewRows = a ? Array.from(new Map(a.review.filter((f) => !ACK_CODES.has(f.code)).map((f) => [rowKey(f), f])).values()) : [];
  const rowFindings = (k: string) => (a?.review ?? []).filter((f) => rowKey(f) === k);
  const costOnly = (k: string) => rowFindings(k).every((f) => f.code === 'COST_DIFFERS');
  const canImportRow = (k: string) => rowFindings(k).every((f) => f.options?.includes('import'));
  const decided = (f: Finding) => {
    const k = rowKey(f);
    if (dec.stock[k]) return true;
    return costOnly(k) && !!dec.master[(f.sku ?? '').toLowerCase()];
  };
  const undecided = reviewRows.filter((f) => !decided(f));
  const blocked = !a || !a.canPost;
  const needAck = !!a && a.duplicate.sameContent.length > 0 && !dec.ack;
  const missingAcks = a ? a.acknowledgements.filter((x) => !dec.acks[x.key]) : [];

  const decisions = (): MigrationDecisions => {
    const skus: NonNullable<MigrationDecisions['skus']> = {};
    for (const f of reviewRows) {
      const k = rowKey(f);
      const sku = f.sku ?? '';
      if (dec.stock[k]) skus[sku] = { ...skus[sku], stock: dec.stock[k] };
    }
    for (const [sku, on] of Object.entries(dec.master)) if (on) skus[sku] = { ...skus[sku], master: 'update' };
    // a SKU with several review lines gets one stock decision (the strictest: exclude wins)
    for (const f of reviewRows) {
      const sku = f.sku ?? '';
      const lines = reviewRows.filter((x) => x.sku === sku).map((x) => dec.stock[rowKey(x)]);
      if (lines.includes('exclude')) skus[sku] = { ...skus[sku], stock: 'exclude' };
    }
    const warehouses: NonNullable<MigrationDecisions['warehouses']> = {};
    for (const [code, v] of Object.entries(dec.store)) warehouses[code] = v === 'create' ? { mode: 'create' } : { mode: 'map', warehouseId: v };
    const acks = Object.fromEntries((a?.acknowledgements ?? []).map((x) => [x.key, !!dec.acks[x.key]]));
    return { skus, warehouses, acknowledgeSameContent: dec.ack, ...acks };
  };

  const post = async () => {
    if (!pv || !a) return;
    const ok = await confirm({
      title: 'Back up and post this migration?',
      body: (
        <div className="grid gap-1">
          <div>MyShop first makes a backup of the database <b>and the product pictures</b>, then adds {a.skus.toCreate} new item(s), their pictures, stock, costs and batches in one step. If anything does not match exactly, nothing is changed.</div>
          <div>A package can be posted once only.</div>
        </div>
      ),
      confirmLabel: 'Back up and post',
    });
    if (!ok) return;
    setBusy('post'); setError(null);
    try {
      const r = await postMigrationPackage(pv.stagingId, decisions());
      setDone(r);
      setPv(null);
      toast[r.result === 'PASS' ? 'success' : 'error'](`Migration ${r.result}`);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid gap-2" data-testid="migration-import">
      <input ref={input} type="file" accept=".zip,application/zip" className="sr-only" aria-label="Import a MyShop migration package (.zip)" onChange={(e) => void onFile(e)} />
      <Button variant="secondary" loading={busy === 'preview'} disabled={!!busy} onClick={() => input.current?.click()}>Import MyShop Migration Package</Button>
      <span className="text-caption text-fg-subtle">Check first: nothing is written until you choose “Back up and post”. Posted once, backed up first (database and pictures), reconciled exactly.</span>

      {error && (
        <Notice tone="warn" className="whitespace-pre-line">
          <b>{error.message}</b>
          {error.items?.length ? <ul className="mt-1 max-h-32 overflow-y-auto">{error.items.map((p, i) => <li key={i}>{p}</li>)}</ul> : null}
        </Notice>
      )}

      {a && pv && (
        <div className="grid gap-2 rounded-sm border border-line p-3" data-testid="migration-preview">
          <b className="text-sm">Package from {a.source.shopName || 'a MyShop'} ({when(a.exportedAt)})</b>
          {a.duplicate.samePackage && (
            <Notice tone="warn"><b>This package was already posted</b> on {when(a.duplicate.samePackage.postedAt)}. It can never be posted twice.</Notice>
          )}
          {a.duplicate.sameContent.length > 0 && (
            <Notice tone="warn" className="grid gap-1" >
              <b>The same items and stock were already posted</b> from another package ({a.duplicate.sameContent.map((d) => when(d.postedAt)).join(', ')}). Posting again can never add stock twice, but please check this is what you want.
              <label className="flex items-center gap-2"><input type="checkbox" checked={dec.ack} onChange={(e) => setDec({ ...dec, ack: e.target.checked })} /> I have checked: post anyway</label>
            </Notice>
          )}
          {a.blocks.length > 0 && (
            <Notice tone="warn"><b>This package cannot be posted</b><ul className="mt-1 max-h-32 overflow-y-auto">{a.blocks.map((b, i) => <li key={i}>{b.message}</li>)}</ul></Notice>
          )}
          <table className="text-meta"><tbody>
            <tr><td>Items to create</td><td className="text-right" data-testid="pv-create">{a.skus.toCreate}</td><td>already here</td><td className="text-right">{a.skus.existing.length}</td></tr>
            <tr><td>Pictures found</td><td className="text-right" data-testid="pv-img-found">{a.images.included}</td><td>missing / damaged</td><td className="text-right" data-testid="pv-img-missing">{a.images.missing} / {a.images.corrupt}</td></tr>
            <tr><td>Stock lines</td><td className="text-right">{a.stock.lines}</td><td>total quantity</td><td className="text-right" data-testid="pv-qty">{a.stock.totalQuantity}</td></tr>
            <tr><td>Inventory value</td><td className="text-right" data-testid="pv-value">{a.stock.reportedValue}</td><td>batch-layer value (source)</td><td className="text-right" data-testid="pv-layer-original">{a.normalization.originalLayerValue}</td></tr>
            {a.normalization.linesAffected > 0 && <tr><td>after rebuild to the stock count</td><td className="text-right" data-testid="pv-layer-normalized">{a.normalization.normalizedLayerValue}</td><td>difference</td><td className="text-right">{a.normalization.difference}</td></tr>}
            <tr><td>Batches</td><td className="text-right">{a.stock.batches} ({a.stock.syntheticBatches} one-per-item)</td><td>needing a decision</td><td className="text-right" data-testid="pv-decisions">{a.needsDecisions}</td></tr>
          </tbody></table>

          {a.acknowledgements.length > 0 && (
            <div className="grid gap-2 rounded-sm border border-warning p-2" data-testid="pv-acks">
              <b className="text-xs">Please acknowledge ({a.acknowledgements.length})</b>
              {a.acknowledgements.map((x) => (
                <div key={x.key} className="grid gap-1">
                  <label className="flex items-center gap-2 text-meta"><input type="checkbox" checked={!!dec.acks[x.key]} onChange={(e) => setDec({ ...dec, acks: { ...dec.acks, [x.key]: e.target.checked } })} /> <b>{x.label}</b> <span className="text-fg-subtle">({x.count})</span></label>
                  {x.key === 'acknowledgeBatchRebuild' && (
                    <details data-testid="pv-norm">
                      <summary className="cursor-pointer text-caption text-fg-muted">
                        The stock count is the official quantity and is never changed. The batch rows had drifted and are rebuilt to it (earliest expiry first). Batch-layer value {a.normalization.originalLayerValue} → {a.normalization.normalizedLayerValue} (difference {a.normalization.difference}); the inventory value {a.stock.reportedValue} does not change.
                      </summary>
                      <table className="mt-1 max-h-48 overflow-y-auto text-caption"><thead><tr><th className="text-left">SKU</th><th>Store</th><th>Stock</th><th>Batches (source)</th><th>Excess / shortfall</th><th>Batches (after)</th><th>Batches changed</th></tr></thead>
                        <tbody>{a.normalization.rows.filter((r) => r.kind !== 'negative').slice(0, 300).map((r) => <tr key={r.sku + r.store}><td>{r.sku}</td><td>{r.store}</td><td className="text-right">{r.stock}</td><td className="text-right">{r.originalBatchQty}</td><td className="text-right">{Number(r.difference) >= 0 ? '+' : ''}{r.difference}</td><td className="text-right">{r.normalizedBatchQty}</td><td className="text-right">{r.batchesAffected}</td></tr>)}</tbody></table>
                    </details>
                  )}
                  {x.key === 'acknowledgeNegativeStock' && (
                    <ul className="text-caption text-fg-muted" data-testid="pv-negative">{a.negativeStock.map((n) => <li key={n.sku + n.store}>{n.sku} in {n.store}: {n.quantity} (value effect {n.valueEffect}). Kept as it is in the source; correct it after the migration.</li>)}</ul>
                  )}
                  {x.key === 'acknowledgeDuplicateBarcodes' && (
                    <ul className="text-caption text-fg-muted" data-testid="pv-barcodes">{a.duplicateBarcodes.map((g) => <li key={g.barcode}>Barcode {g.barcode}: {g.skus.join(', ')}. Not changed; correct before go-live.</li>)}</ul>
                  )}
                </div>
              ))}
            </div>
          )}

          {a.warehouses.some((w) => w.used) && (
            <div className="grid gap-1" data-testid="pv-stores">
              <b className="text-xs">Stores</b>
              {a.warehouses.filter((w) => w.used).map((w) => (
                <label key={w.code} className="flex flex-wrap items-center gap-2 text-meta">
                  <span>Stock of store “{w.name}” ({w.code}) goes to</span>
                  <select className="input w-auto" aria-label={`Destination of store ${w.code}`} value={dec.store[w.code] ?? 'create'} onChange={(e) => setDec({ ...dec, store: { ...dec.store, [w.code]: e.target.value } })}>
                    {a.destStores.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.code})</option>)}
                    {!a.destStores.some((s) => s.code.toLowerCase() === w.code.toLowerCase()) && <option value="create">a new store “{w.name}”</option>}
                  </select>
                </label>
              ))}
            </div>
          )}

          {a.skus.existing.length > 0 && (
            <div className="grid gap-1" data-testid="pv-existing">
              <b className="text-xs">Items that already exist here (matched by SKU)</b>
              <div className="text-caption text-fg-subtle">Their data is kept unless you tick “update”. Stock is never added on top of existing stock or movements.</div>
              <ul className="max-h-40 overflow-y-auto text-meta">
                {a.skus.existing.map((s) => (
                  <li key={s.sku} className="flex flex-wrap items-center gap-2">
                    <span><b>{s.sku}</b> {s.destName}{s.diffs.length ? ` — differs in ${s.diffs.join(', ')}` : ' — same data'}{s.hasStock || s.hasMovements ? ' — has stock or movements' : ''}</span>
                    <label className="flex items-center gap-1"><input type="checkbox" aria-label={`Update the master data of ${s.sku}`} checked={!!dec.master[s.sku.toLowerCase()]} onChange={(e) => setDec({ ...dec, master: { ...dec.master, [s.sku.toLowerCase()]: e.target.checked } })} /> update</label>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {reviewRows.length > 0 && (
            <div className="grid gap-1" data-testid="pv-review">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-xs">Needs your decision ({reviewRows.length})</b>
                <Button size="sm" variant="secondary" onClick={() => setDec({ ...dec, stock: { ...dec.stock, ...Object.fromEntries(reviewRows.filter((f) => !decided(f)).map((f) => [rowKey(f), 'exclude' as const])) } })}>Exclude all that are still undecided</Button>
              </div>
              <div className="text-caption text-fg-subtle">Nothing is rounded or dropped silently. An excluded line is not imported and is listed in the reconciliation.</div>
              <ul className="max-h-56 overflow-y-auto text-meta">
                {reviewRows.map((f) => {
                  const k = rowKey(f);
                  return (
                    <li key={k} className="flex flex-wrap items-center gap-2 border-t border-line py-1">
                      <span className="flex-1 min-w-[16rem]">{rowFindings(k).map((x) => x.message).join(' ')}</span>
                      <label className="flex items-center gap-1"><input type="radio" name={`d-${k}`} checked={dec.stock[k] === 'exclude'} onChange={() => setDec({ ...dec, stock: { ...dec.stock, [k]: 'exclude' } })} /> exclude</label>
                      {canImportRow(k) && <label className="flex items-center gap-1"><input type="radio" name={`d-${k}`} checked={dec.stock[k] === 'import'} onChange={() => setDec({ ...dec, stock: { ...dec.stock, [k]: 'import' } })} /> import</label>}
                      {costOnly(k) && <span className="text-caption text-fg-subtle">or tick “update” above</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {a.images.missing + a.images.corrupt > 0 && (
            <div className="text-caption text-fg-subtle" data-testid="pv-img-note">{a.images.missing + a.images.corrupt} item(s) have no usable picture in the package; they are imported without one.</div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button loading={busy === 'post'} disabled={!!busy || blocked || undecided.length > 0 || needAck || missingAcks.length > 0} onClick={() => void post()} data-testid="pv-post">Back up and post</Button>
            <Button variant="secondary" disabled={!!busy} onClick={() => { setPv(null); setError(null); }}>Cancel</Button>
            {!blocked && undecided.length > 0 && <span className="text-caption text-fg-subtle">{undecided.length} line(s) still need a decision.</span>}
          </div>
        </div>
      )}

      {done && <MigrationResult r={done} />}

      {history.length > 0 && (
        <div className="grid gap-1" data-testid="migration-history">
          <b className="text-xs">Posted on this PC</b>
          <ul className="text-meta">
            {history.map((h) => (
              <li key={h.package_id} className="flex flex-wrap items-center gap-2">
                <span>{when(h.posted_at)} — {h.source_shop || 'a MyShop'} — <b>{h.result ?? 'not reconciled'}</b></span>
                <button type="button" className="text-brand hover:underline" onClick={() => void getMigrationPackage(h.package_id).then((p) => p.report && downloadReport(p.report)).catch(fail)}>Download the reconciliation</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function downloadReport(report: ReconciliationReport) {
  saveBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), `migration-reconciliation_${report.packageId.slice(0, 8)}.json`);
}

function MigrationResult({ r }: { r: MigrationPostResult }) {
  const bad = r.report.checks.filter((c) => !c.ok);
  return (
    <div className="grid gap-1" data-testid="migration-result">
      <Notice tone={r.result === 'PASS' ? 'ok' : 'warn'}>
        <b data-testid="result-verdict">Migration {r.result}</b> — {r.counts.skusCreated} item(s) created, {r.counts.movements} stock line(s), {r.counts.batches} batch(es), {r.counts.pictures} picture(s). Backup: {r.backup}.
        {r.report.excluded.length > 0 && <div>{r.report.excluded.length} stock line(s) were excluded by you and are not here.</div>}
        {r.report.images.missingInPackage.length + r.report.images.corruptInPackage.length > 0 && <div>{r.report.images.missingInPackage.length + r.report.images.corruptInPackage.length} item(s) had no usable picture in the package.</div>}
        {r.report.notes.map((n, i) => <div key={i}>{n}</div>)}
      </Notice>
      <details>
        <summary className="cursor-pointer text-meta">Reconciliation: source against destination ({r.report.checks.length - bad.length} of {r.report.checks.length} exact)</summary>
        <table className="mt-1 text-caption"><thead><tr><th className="text-left">Check</th><th>Source</th><th>Here</th><th>Difference</th></tr></thead>
          <tbody>{r.report.checks.map((c) => <tr key={c.key} className={c.ok ? '' : 'text-danger'}><td>{c.label}</td><td className="text-right">{c.expected}</td><td className="text-right">{c.actual}</td><td className="text-right">{c.diff}</td></tr>)}</tbody>
        </table>
      </details>
      <Button size="sm" variant="secondary" className="justify-self-start" onClick={() => downloadReport(r.report)}>Download the reconciliation report</Button>
    </div>
  );
}
