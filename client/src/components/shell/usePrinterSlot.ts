/**
 * WP-11 status-bar printer slot (desktop app only): which printer receipts go to, and whether the last print failed.
 * "ready" = a paper printer is chosen or is Windows' default; "not set" = none, or only a file printer (PDF/XPS);
 * "failed" = the last print did not go out (the reason is in the tooltip).
 */
import { useEffect, useState } from 'react';
import { canPrintSilently, getDeviceSettings, getPrinterStatus, listPrinters, subscribePrinterStatus, type PrinterStatus } from '../../services/printer/printDocument';
import { shopApi } from '../../services/shopApi';

export type PrinterSlot = { tone: 'ok' | 'warn' | 'bad'; label: string; title: string } | null;

export function resolvePrinterSlot(
  printers: { name: string; isDefault: boolean; isFile: boolean }[],
  devicePrinter: string | null,
  shopPrinter: string | null,
  last: PrinterStatus
): PrinterSlot {
  if (last.state === 'failed') return { tone: 'bad', label: 'Last print failed', title: last.reason ?? 'The last print did not go out.' };
  const wanted = (devicePrinter || shopPrinter || '').trim();
  const target = wanted ? printers.find((p) => p.name === wanted) : printers.find((p) => p.isDefault);
  if (!target) return { tone: 'warn', label: wanted?'Printer unavailable':'Printer not set', title: wanted ? `"${wanted}" is not installed on this PC.` : 'No default printer on this PC.' };
  if (target.isFile) return { tone: 'warn', label: wanted?'File printer selected':'System default · File printer', title: `"${target.name}" saves to a file; choose a paper printer in Settings › Printers.` };
  return { tone: 'ok', label: `Printer ${target.name}`, title: last.state === 'ok' ? 'The last print went out.' : 'Ready.' };
}

export function usePrinterSlot(enabled: boolean): PrinterSlot {
  const [slot, setSlot] = useState<PrinterSlot>(null);
  useEffect(() => {
    if (!enabled || !canPrintSilently()) return;
    let alive = true;
    const load = async () => {
      const [printers, device, pos] = await Promise.all([listPrinters(), getDeviceSettings(), shopApi.getPosSettings().catch(() => null)]);
      if (alive) setSlot(resolvePrinterSlot(printers ?? [], device?.receiptPrinter ?? null, pos?.default_printer_name ?? null, getPrinterStatus()));
    };
    void load();
    const off = subscribePrinterStatus(() => void load());
    const onChange = () => void load();
    window.addEventListener('myshop:printer-settings', onChange);
    return () => {
      alive = false;
      off();
      window.removeEventListener('myshop:printer-settings', onChange);
    };
  }, [enabled]);
  return slot;
}
