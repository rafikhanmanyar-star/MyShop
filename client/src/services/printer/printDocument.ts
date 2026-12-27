/**
 * WP-11: one way to print a receipt, a Z-slip or a test page, with an honest outcome.
 * - Default (1.2.15), desktop app and browser: the Windows print dialog through a hidden frame, exactly as v1.1.33 printed
 *   (the version that works on the shop's thermal printer). The page cannot know whether paper came out: `needsConfirm`.
 * - Desktop app, only when this PC chose "Without a dialog": the guarded silent print (electron `print-document-guarded`):
 *   this PC's printer, else the shop's, else Windows' default; a file printer is refused, no answer in time is a failure.
 * The last outcome feeds the status bar's printer slot.
 */
export type PrintOutcome = { ok: boolean; reason: string | null; printer?: string | null; needsConfirm?: boolean };

export interface InstalledPrinter { name: string; displayName: string; isDefault: boolean; isFile: boolean; status?: number | null }
/** 'dialog' (default): the Windows print dialog through the page, the way v1.1.33 printed. 'silent': no dialog, only when chosen on this PC. */
export type PrintMethod = 'silent' | 'dialog';
export interface DeviceSettings { receiptPrinter: string | null; paperWidth: 58 | 80; copies: number; printMethod?: PrintMethod }

type ElectronPrinting = {
  printDocumentGuarded?: (html: string, printerName?: string, timeoutMs?: number) => Promise<PrintOutcome>;
  listPrinters?: () => Promise<InstalledPrinter[]>;
  getDeviceSettings?: () => Promise<DeviceSettings>;
  setDeviceSettings?: (patch: Partial<DeviceSettings>) => Promise<DeviceSettings>;
};
const electron = (): ElectronPrinting | undefined => (typeof window !== 'undefined' ? ((window as any).electronAPI as ElectronPrinting | undefined) : undefined);

export const canPrintSilently = () => !!electron()?.printDocumentGuarded;
export const listPrinters = async (): Promise<InstalledPrinter[] | null> => (electron()?.listPrinters ? electron()!.listPrinters!() : null);
export const getDeviceSettings = async (): Promise<DeviceSettings | null> => (electron()?.getDeviceSettings ? electron()!.getDeviceSettings!() : null);
export const setDeviceSettings = async (patch: Partial<DeviceSettings>): Promise<DeviceSettings | null> =>
  electron()?.setDeviceSettings ? electron()!.setDeviceSettings!(patch) : null;

let methodCache: PrintMethod | null = null;
if (typeof window !== 'undefined') window.addEventListener('myshop:printer-settings', () => { methodCache = null; });
/** How THIS PC prints: with the Windows dialog unless the person chose "Without a dialog" in Settings (browser: always the dialog). */
export async function getPrintMethod(): Promise<PrintMethod> {
  if (!electron()?.getDeviceSettings) return 'dialog';
  if (methodCache) return methodCache;
  try {
    methodCache = (await electron()!.getDeviceSettings!())?.printMethod === 'silent' ? 'silent' : 'dialog';
  } catch {
    methodCache = 'dialog';
  }
  return methodCache;
}

// ── last outcome (status bar) ──
export type PrinterStatus = { state: 'unknown' | 'ok' | 'failed'; printer: string | null; reason: string | null; at: number | null };
let status: PrinterStatus = { state: 'unknown', printer: null, reason: null, at: null };
const listeners = new Set<(s: PrinterStatus) => void>();
export const getPrinterStatus = () => status;
export function subscribePrinterStatus(fn: (s: PrinterStatus) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function recordPrintOutcome(o: PrintOutcome) {
  if (o.needsConfirm) return;
  status = { state: o.ok ? 'ok' : 'failed', printer: o.printer ?? null, reason: o.ok ? null : o.reason, at: Date.now() };
  listeners.forEach((fn) => fn(status));
}

/** The print dialog through an invisible frame. Frame size and timing are v1.1.33's: do not shrink the frame (1.2.x used 0×0). */
export function printWithDialog(html: string): Promise<PrintOutcome> {
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:100%;height:100%;border:0;opacity:0;pointer-events:none';
    document.body.appendChild(iframe);
    const doc = iframe.contentWindow?.document;
    if (!doc) {
      iframe.remove();
      return resolve({ ok: false, reason: 'The print could not start.' });
    }
    doc.open();
    doc.write(html);
    doc.close();
    const win = iframe.contentWindow!;
    const go = () => {
      try {
        win.focus();
        win.print();
      } catch {
        /* reported below */
      }
      setTimeout(() => {
        iframe.remove();
        resolve({ ok: false, reason: null, needsConfirm: true });
      }, 1000);
    };
    const fonts = (win.document as any).fonts;
    if (fonts?.ready?.then) Promise.race([fonts.ready, new Promise((r) => setTimeout(r, 2000))]).then(() => setTimeout(go, 280));
    else setTimeout(go, 280);
  });
}

/** Print `html`; the outcome is recorded for the status bar. Without a `method` it follows this PC's setting (receipts, Z-slips, statements). */
export async function printDocument(html: string, printerName?: string | null, timeoutMs = 20000, method?: PrintMethod): Promise<PrintOutcome> {
  const api = electron();
  let outcome: PrintOutcome;
  if (api?.printDocumentGuarded && (method ?? (await getPrintMethod())) === 'silent') {
    try {
      outcome = await api.printDocumentGuarded(html, printerName || undefined, timeoutMs);
    } catch (e: any) {
      outcome = { ok: false, reason: e?.message || 'The print could not start.' };
    }
  } else {
    outcome = await printWithDialog(html);
  }
  recordPrintOutcome(outcome);
  return outcome;
}
