/**
 * WP-11: the receipt printer of THIS PC (desktop app only), kept in this PC's config (device.json), so each counter
 * prints to its own printer. Installed printers come from Windows; file printers (PDF/XPS/OneNote/Fax) are listed but
 * cannot be chosen for silent printing. Empty = the shop's printer name, else Windows' default.
 */
import React, { useEffect, useState } from 'react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { getDeviceSettings, listPrinters, setDeviceSettings, type DeviceSettings, type InstalledPrinter, type PrintMethod } from '../../../services/printer/printDocument';
import { shopApi } from '../../../services/shopApi';
import { printTestReceipt } from './receiptSample';

export default function ThisPcPrinter({ canEdit }: { canEdit: boolean }) {
  const [printers, setPrinters] = useState<InstalledPrinter[] | null>(null);
  const [device, setDevice] = useState<DeviceSettings | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setPrinters(await listPrinters());
    setDevice(await getDeviceSettings());
  };
  useEffect(() => { void refresh(); }, []);
  if (printers == null) return null; // not the desktop app

  const choose = async (patch: Partial<DeviceSettings>) => {
    const next = await setDeviceSettings(patch);
    setDevice(next);
    setMsg(null);
    window.dispatchEvent(new Event('myshop:printer-settings'));
  };
  const test = async () => {
    setBusy(true);
    try {
      const o = await printTestReceipt(await shopApi.getReceiptSettings(), device?.receiptPrinter ?? null);
      setMsg(o.ok ? { ok: true, text: `Test receipt sent to ${o.printer ?? 'the printer'}.` } : { ok: false, text: `Not printed: ${o.reason ?? 'unknown reason'}` });
    } finally {
      setBusy(false);
    }
  };
  const def = printers.find((p) => p.isDefault);

  return (
    <Card title="This PC's receipt printer" className="min-[901px]:col-span-2" data-testid="this-pc-printer">
      <div className="grid gap-3 text-sm">
        <label className="grid gap-1">
          <span className="font-medium">Printer</span>
          <select className="input" value={device?.receiptPrinter ?? ''} disabled={!canEdit} onChange={(e) => void choose({ receiptPrinter: e.target.value || null })} aria-label="This PC's receipt printer">
            <option value="">Same as the shop setting{def ? ` (Windows default: ${def.name}${def.isFile ? ' — saves to a file' : ''})` : ''}</option>
            {device?.receiptPrinter && !printers.some((p) => p.name === device.receiptPrinter) && (
              <option value={device.receiptPrinter}>{device.receiptPrinter} — not installed on this PC</option>
            )}
            {printers.map((p) => (
              <option key={p.name} value={p.name} disabled={p.isFile}>
                {p.displayName}{p.isDefault ? ' (default)' : ''}{p.isFile ? ' — saves to a file, cannot print receipts' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="grid max-w-[200px] gap-1">
          <span className="font-medium">Paper width</span>
          <select className="input" value={device?.paperWidth ?? 80} disabled={!canEdit} onChange={(e) => void choose({ paperWidth: Number(e.target.value) as 58 | 80 })}>
            <option value={80}>80 mm</option>
            <option value={58}>58 mm</option>
          </select>
        </label>
        <label className="grid max-w-[420px] gap-1">
          <span className="font-medium">How receipts are printed</span>
          <select className="input" value={device?.printMethod ?? 'dialog'} disabled={!canEdit} onChange={(e) => void choose({ printMethod: e.target.value as PrintMethod })} aria-label="How this PC prints receipts">
            <option value="dialog">With the Windows print dialog (recommended)</option>
            <option value="silent">Without a dialog</option>
          </select>
          <span className="text-caption text-fg-subtle">Choose "Without a dialog" only if receipts print correctly that way on this printer. The choice is saved on this PC.</span>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" loading={busy} onClick={() => void test()}>Print test receipt on this PC</Button>
          <Button type="button" variant="ghost" onClick={() => void refresh()}>Find printers again</Button>
        </div>
        {msg && <p role="status" className={msg.ok ? 'text-success' : 'text-danger'}>{msg.text}</p>}
        <p className="text-caption text-fg-subtle">Saved on this PC only. With the Windows dialog, pick the receipt printer in the dialog (set it as the Windows default so it is already selected); the printer chosen above is used only when printing without a dialog.</p>
      </div>
    </Card>
  );
}
