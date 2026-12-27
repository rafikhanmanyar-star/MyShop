import React, { useCallback, useEffect, useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { shopApi } from '../../../services/shopApi';
import { createBarcodeScanner } from '../../../services/barcode/barcodeScanner';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { Field, LoadState, LockBanner, Notice, SectionHeading, SettingsFooter, Unavailable, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import PrinterSelect from './PrinterSelect';
import ThisPcPrinter from './ThisPcPrinter';
import { printTestReceipt } from './receiptSample';

interface PrinterForm {
  default_printer_name: string;
  receipt_copies: number;
}

/**
 * Printers & devices (prototype placeholder `s-*-04-printers`): receipt printer and copies, test
 * print and a scanner test (from the orphaned POSHardwareTest). Owner edits; cashier reads.
 * Discovery on this PC and the cash-drawer test belong to WP-11 and are shown unavailable.
 */
export default function PrintersSection({ canEdit, label, userName }: SectionProps) {
  const toast = useToast();
  const lock = useSectionLock('printers', canEdit, userName);
  const [printing, setPrinting] = useState(false);
  const [scans, setScans] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const stopScan = useRef<(() => void) | null>(null);

  const load = useCallback(async (): Promise<PrinterForm> => {
    const pos = await shopApi.getPosSettings();
    return { default_printer_name: (pos?.default_printer_name || '').trim(), receipt_copies: Number(pos?.receipt_copies) || 1 };
  }, []);
  const save = useCallback(async (next: PrinterForm) => {
    const fresh = await shopApi.getPosSettings();
    await shopApi.updatePosSettings({ ...fresh, ...next, default_printer_name: next.default_printer_name.trim() });
  }, []);
  const form = useSettingsForm<PrinterForm>({
    load,
    save,
    lock,
    canEdit,
    validate: (v) => (v.receipt_copies < 1 || v.receipt_copies > 5 ? 'Copies must be 1–5' : null),
    onSaved: () => toast.success('Saved'),
    onError: (m) => toast.error(m),
  });
  useRegisterSettingsForm(form);
  const v = form.value;
  const ro = !form.editable;

  useEffect(() => () => stopScan.current?.(), []);

  const startScan = () => {
    const scanner = createBarcodeScanner((code: string) => setScans((s) => [code, ...s].slice(0, 5)));
    scanner.start();
    setScanning(true);
    const t = window.setTimeout(() => stopScan.current?.(), 30_000);
    stopScan.current = () => {
      window.clearTimeout(t);
      scanner.stop();
      setScanning(false);
      stopScan.current = null;
    };
  };

  const testPrint = async () => {
    setPrinting(true);
    try {
      const o = await printTestReceipt(await shopApi.getReceiptSettings());
      if (o.needsConfirm) toast.info('Print dialog opened. Check your selected printer and confirm printing.');
      else if (o.ok) toast.success(o.printer ? `Test receipt sent to ${o.printer}` : 'Test receipt sent');
      else toast.error(`Not printed: ${o.reason}`);
    } catch {
      toast.error('Could not print. Check the printer, or allow pop-ups in the browser.');
    } finally {
      setPrinting(false);
    }
  };

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <LoadState form={form} />
      {v && (
        <div className="grid max-w-[820px] grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
          <ThisPcPrinter canEdit={canEdit} />
          <Card title="Shop receipt printer fallback" className="min-[901px]:col-span-2">
            <div className="grid grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
              <Field label="Printer" htmlFor="printers-name">
                <PrinterSelect id="printers-name" value={v.default_printer_name} disabled={ro} onChange={(n) => form.update({ default_printer_name: n })} />
              </Field>
              <Field label="Copies per sale" htmlFor="printers-copies">
                <input
                  id="printers-copies"
                  type="number"
                  min={1}
                  max={5}
                  className="input tabular-nums"
                  value={v.receipt_copies}
                  disabled={ro}
                  onChange={(e) => form.update({ receipt_copies: parseInt(e.target.value, 10) || 1 })}
                />
              </Field>
              <div className="flex flex-wrap items-center gap-2.5 min-[901px]:col-span-2">
                <Button type="button" variant="secondary" loading={printing} onClick={() => void testPrint()}>
                  Print test receipt
                </Button>
              </div>
              <Notice className="min-[901px]:col-span-2">
                Saved for the whole shop: a PC without its own printer (above) prints to this one.{!canEdit && ' Only the owner can change printers.'}
              </Notice>
            </div>
          </Card>
          <Card title="Cash drawer">
            <div className="flex flex-col items-start gap-2">
              <Button type="button" variant="secondary" disabled>
                Open drawer (test)
              </Button>
              <Unavailable owner="WP-11">Not available yet. MyShop cannot open the cash drawer in this version.</Unavailable>
            </div>
          </Card>
          <Card title="Barcode scanner">
            <div className="flex flex-col items-start gap-2">
              <Button type="button" variant="secondary" disabled={scanning} onClick={startScan}>
                {scanning ? 'Scan a barcode now…' : 'Test scanner'}
              </Button>
              <div className="text-caption text-fg-subtle" aria-live="polite">
                {scans.length ? `Last scanned: ${scans.join(', ')}` : 'Starts a 30-second test; scanned codes appear here.'}
              </div>
            </div>
          </Card>
        </div>
      )}
      {v && canEdit && <SettingsFooter form={form} />}
    </div>
  );
}
