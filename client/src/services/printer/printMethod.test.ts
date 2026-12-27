/**
 * 1.2.14: how a receipt is sent to the printer. The desktop app prints silently with a document built for it (paper width declared, content
 * height only); a PC that chose "Windows print dialog" (the way v1.1.33 printed) gets the old document and the dialog; the printer
 * selection (this PC's printer, else the shop's) is passed through unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/edition', () => ({ IS_STANDALONE: true, hasFeature: () => false }));
vi.mock('../receipt/barcodeUtil', () => ({ generateBarcodeBase64: () => '' }));

const sale = {
  storeName: 'Karim General Store', receiptNumber: 'S-1', date: '2026-10-17', time: '14:05',
  items: [{ name: 'Tea', quantity: 1, unitPrice: 100, total: 100 }], subtotal: 100, discount: 0, tax: 0, total: 100, payments: [{ method: 'Cash', amount: 100 }],
} as any;

const bridge = (printMethod: 'silent' | 'dialog') => ({
  printDocumentGuarded: vi.fn().mockResolvedValue({ ok: true, reason: null, printer: 'XP-80C' }),
  getDeviceSettings: vi.fn().mockResolvedValue({ receiptPrinter: 'XP-80C', paperWidth: 80, copies: 1, printMethod }),
});

async function freshPrinter() {
  vi.resetModules();
  const { createThermalPrinter } = await import('./thermalPrinter');
  return createThermalPrinter({ receiptSettings: { receipt_width: '80mm' } as any });
}

describe('receipt printing: this PC chose "Without a dialog"', () => {
  beforeEach(() => { (window as any).electronAPI = bridge('silent'); });
  afterEach(() => { delete (window as any).electronAPI; });

  it('sends the silent document to this PC\'s printer, once, with the printer name unchanged', async () => {
    const printer = await freshPrinter();
    expect(await printer.printReceipt({ ...sale, printerName: 'XP-80C' })).toBe(true);
    const api = (window as any).electronAPI;
    expect(api.printDocumentGuarded).toHaveBeenCalledTimes(1);
    const [html, printerName, timeout] = api.printDocumentGuarded.mock.calls[0];
    expect(html).toContain('<meta name="myshop-paper-width-mm" content="80">');
    expect(html).not.toMatch(/100vh/);
    expect(printerName).toBe('XP-80C');
    expect(timeout).toBe(20000);
  });

  it('two receipts in a row are two separate, identical-geometry jobs', async () => {
    const printer = await freshPrinter();
    await printer.printReceipt({ ...sale });
    await printer.printReceipt({ ...sale, receiptNumber: 'S-2' });
    const calls = (window as any).electronAPI.printDocumentGuarded.mock.calls;
    expect(calls).toHaveLength(2);
    const css = (h: string) => /<style>([\s\S]*?)<\/style>/.exec(h.replace(/<style>@font-face[\s\S]*?<\/style>/, ''))![1];
    expect(css(calls[0][0])).toBe(css(calls[1][0]));
  });
});

describe('receipt printing: the Windows print dialog (default, the v1.1.33 way)', () => {
  beforeEach(() => { (window as any).electronAPI = bridge('dialog'); });
  afterEach(() => { delete (window as any).electronAPI; });

  it('builds the OLD document and does not use the silent print', async () => {
    const printSpy = vi.fn();
    const created: HTMLIFrameElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'iframe') created.push(el as HTMLIFrameElement);
      return el;
    }) as any);
    const printer = await freshPrinter();
    const p = printer.printReceipt({ ...sale });
    await vi.waitFor(() => expect(created.length).toBe(1));
    const win = created[0].contentWindow as Window;
    (win as any).print = printSpy;
    await p;
    const written = created[0].contentDocument?.documentElement.outerHTML ?? '';
    expect((window as any).electronAPI.printDocumentGuarded).not.toHaveBeenCalled();
    expect(written).toContain('size: 80mm auto');
    expect(written).not.toContain('myshop-paper-width-mm');
    // v1.1.33's frame: full size and invisible (a 0×0 frame was never proven on a printer).
    expect(created[0].style.width).toBe('100%');
    expect(created[0].style.height).toBe('100%');
    vi.restoreAllMocks();
  });
});
