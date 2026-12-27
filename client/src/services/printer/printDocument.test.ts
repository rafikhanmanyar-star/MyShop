import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPrinterStatus, printDocument, subscribePrinterStatus } from './printDocument';
import { resolvePrinterSlot } from '../../components/shell/usePrinterSlot';

const idle = { state: 'unknown' as const, printer: null, reason: null, at: null };

const choseSilent = { getDeviceSettings: async () => ({ receiptPrinter: null, paperWidth: 80, copies: 1, printMethod: 'silent' }) };

describe('WP-11 printing outcome', () => {
  afterEach(() => {
    delete (window as any).electronAPI;
    window.dispatchEvent(new Event('myshop:printer-settings'));
  });

  it('desktop app, nothing chosen: Z-slips and statements use the print dialog like receipts, not the silent print', async () => {
    const guarded = vi.fn();
    (window as any).electronAPI = { printDocumentGuarded: guarded, getDeviceSettings: async () => ({ printMethod: 'dialog' }) };
    window.dispatchEvent(new Event('myshop:printer-settings'));
    expect(await printDocument('<p>x</p>', 'XP-80C')).toMatchObject({ needsConfirm: true });
    expect(guarded).not.toHaveBeenCalled();
  });

  it('desktop app: the guarded print answers, and a failure is recorded with its reason', async () => {
    (window as any).electronAPI = { ...choseSilent, printDocumentGuarded: vi.fn().mockResolvedValue({ ok: false, reason: '"Microsoft Print to PDF" saves to a file instead of printing.', printer: 'Microsoft Print to PDF' }) };
    const seen: string[] = [];
    const off = subscribePrinterStatus((s) => seen.push(s.state));
    const o = await printDocument('<p>x</p>', 'XP-80C');
    off();
    expect(o.ok).toBe(false);
    expect((window as any).electronAPI.printDocumentGuarded).toHaveBeenCalledWith('<p>x</p>', 'XP-80C', 20000);
    expect(getPrinterStatus()).toMatchObject({ state: 'failed', printer: 'Microsoft Print to PDF', reason: expect.stringMatching(/saves to a file/) });
    expect(seen).toEqual(['failed']);
  });

  it('desktop app: an exception from the bridge is a failure, never "printed"', async () => {
    (window as any).electronAPI = { ...choseSilent, printDocumentGuarded: vi.fn().mockRejectedValue(new Error('bridge gone')) };
    expect(await printDocument('<p>x</p>')).toEqual({ ok: false, reason: 'bridge gone' });
  });

  it('desktop app: success is recorded as ok', async () => {
    (window as any).electronAPI = { ...choseSilent, printDocumentGuarded: vi.fn().mockResolvedValue({ ok: true, reason: null, printer: 'XP-80C' }) };
    await printDocument('<p>x</p>');
    expect(getPrinterStatus()).toMatchObject({ state: 'ok', printer: 'XP-80C', reason: null });
  });
});

describe('WP-11 status-bar printer slot', () => {
  const list = [{ name: 'Microsoft Print to PDF', isDefault: true, isFile: true }, { name: 'XP-80C', isDefault: false, isFile: false }];
  it('this PC\'s printer wins over the shop setting', () => {
    expect(resolvePrinterSlot(list, 'XP-80C', 'Other', idle)).toMatchObject({ tone: 'ok', label: 'Printer XP-80C' });
  });
  it('a file printer is explicitly identified as the system default', () => {
    expect(resolvePrinterSlot(list, null, null, idle)).toMatchObject({ tone: 'warn', label: 'System default · File printer', title: expect.stringMatching(/saves to a file/) });
  });
  it('a named printer that is not installed says so', () => {
    expect(resolvePrinterSlot(list, null, 'TM-T20', idle)).toMatchObject({ tone: 'warn', title: expect.stringMatching(/not installed/) });
  });
  it('the last failed print shows until a print succeeds', () => {
    expect(resolvePrinterSlot(list, 'XP-80C', null, { state: 'failed', printer: 'XP-80C', reason: 'did not answer within 20 s', at: 1 })).toMatchObject({ tone: 'bad', label: 'Last print failed', title: 'did not answer within 20 s' });
  });
});
