/**
 * WP-12 / D3: Full export (.zip, includes pictures) and importing a MyShop export into a new shop.
 * Import is offered on the shop PC only (Simple / Network Main PC); the server refuses a shop that already has
 * items, sales or khata, checks the whole file first and makes a backup before writing anything.
 */
import React, { useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import { useConfirm } from '../../../components/ui/ConfirmDialog';
import { useToast } from '../../../components/ui/Toast';
import { isCloud } from '../../../config/edition';
import { downloadPortableExport, importPortableExport, type PortableImportResult } from '../../../services/portableExport';
import { Notice } from '../SettingsKit';

export function PortableExport() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [sales, setSales] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const name = await downloadPortableExport(sales);
      toast.success(`Export ready: ${name}`);
    } catch (e: any) {
      toast.error(e?.error || e?.message || 'The export failed.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-1" data-testid="portable-export">
      <Button variant="secondary" loading={busy} onClick={() => void run()}>Full export (.zip, includes pictures)</Button>
      <label className="flex items-center gap-2 text-caption text-fg-muted">
        <input type="checkbox" checked={sales} onChange={(e) => setSales(e.target.checked)} /> Include sale history (for reference; it is not imported)
      </label>
      <span className="text-caption text-fg-subtle">Items and pictures, categories, stock, customers and khata balances: to move this shop to another PC or edition.</span>
    </div>
  );
}

export function PortableImport() {
  const toast = useToast();
  const confirm = useConfirm();
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: true; r: PortableImportResult } | { ok: false; error: string; problems?: string[] } | null>(null);
  if (isCloud()) return null; // Cloud: the export is made here and imported on the shop PC.

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const ok = await confirm({
      title: `Import ${file.name}?`,
      body: 'For a new shop only: it adds the items, pictures, categories, stock, customers and khata balances from the export. A backup of this shop is made first. A shop that already has items, sales or khata is refused and nothing changes.',
      confirmLabel: 'Import',
    });
    if (!ok) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await importPortableExport(file);
      setResult({ ok: true, r });
      toast.success(`Imported ${r.imported.items} item(s) and ${r.imported.customers} customer(s)`);
    } catch (err: any) {
      setResult({ ok: false, error: err?.error || err?.message || 'The import failed.', problems: err?.data?.problems });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-1" data-testid="portable-import">
      <input ref={input} type="file" accept=".zip,application/zip" className="sr-only" aria-label="Import a MyShop export (.zip)" onChange={(e) => void onFile(e)} />
      <Button variant="secondary" loading={busy} onClick={() => input.current?.click()}>MyShop export (.zip)</Button>
      <span className="text-caption text-fg-subtle">Into a new shop only. A backup is made first.</span>
      {result?.ok === true && (
        <Notice tone="ok">
          Imported {result.r.imported.items} item(s) ({result.r.imported.pictures} with pictures), {result.r.imported.categories} categor{result.r.imported.categories === 1 ? 'y' : 'ies'}, stock for {result.r.imported.stock} item(s), {result.r.imported.customers} customer(s), {result.r.imported.khata} opening khata balance(s). Backup made first: {result.r.backup}.
          {result.r.salesHistoryNotImported != null && <div>The file's sale history ({result.r.salesHistoryNotImported} {result.r.salesHistoryNotImported === 1 ? 'sale' : 'sales'}) is for reference and was not imported.</div>}
          {result.r.warnings.slice(0, 10).map((w, i) => <div key={i}>{w}</div>)}
        </Notice>
      )}
      {result?.ok === false && (
        <Notice tone="warn">
          <b>{result.error}</b>
          {result.problems?.length ? <ul className="mt-1 max-h-32 overflow-y-auto">{result.problems.map((p, i) => <li key={i}>{p}</li>)}</ul> : null}
        </Notice>
      )}
    </div>
  );
}
