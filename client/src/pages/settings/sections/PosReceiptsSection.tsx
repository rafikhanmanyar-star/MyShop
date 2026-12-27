import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { posApi, shopApi } from '../../../services/shopApi';
import MyPinCard from './MyPinCard';
import { generateReceiptHTML } from '../../../services/receipt/receiptBuilder';
import { hasFeature } from '../../../config/edition';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { CheckRow, Field, LoadState, LockBanner, SectionHeading, SettingsFooter, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import MoreReceiptOptions from './MoreReceiptOptions';
import PrinterSelect from './PrinterSelect';
import { hashKey, printTestReceipt, sampleSale, withMobileQr } from './receiptSample';

interface PosForm {
  pos: { auto_print_receipt: boolean; default_printer_name: string; archive_history_days: number; quick_pin_enabled: boolean };
  /** WP-08 (Network / Cloud): every counter of the shop requires an open shift before selling. */
  requireShift: boolean;
  receipt: Record<string, any>;
}

/**
 * POS & receipts (prototype `s-*-03-pos`): paper, printer, behaviour switches, header/footer,
 * test print and a live preview built by the real receipt renderer. Switches whose behaviour does
 * not exist yet are shown unavailable with their owning WP.
 */
export default function PosReceiptsSection({ canEdit, label, userName, edition }: SectionProps) {
  const toast = useToast();
  const lock = useSectionLock('pos', canEdit, userName);
  const [printing, setPrinting] = useState(false);

  const load = useCallback(async (): Promise<PosForm> => {
    const [pos, receipt, shiftReq] = await Promise.all([
      shopApi.getPosSettings(),
      shopApi.getReceiptSettings(),
      edition === 'simple' ? Promise.resolve(null) : posApi.shiftRequirement().catch(() => null),
    ]);
    return {
      pos: {
        auto_print_receipt: pos?.auto_print_receipt ?? true,
        default_printer_name: (pos?.default_printer_name || '').trim(),
        archive_history_days: Math.min(3650, Math.max(1, parseInt(String(pos?.archive_history_days ?? 30), 10) || 30)),
        quick_pin_enabled: !!pos?.quick_pin_enabled,
      },
      requireShift: !!shiftReq?.terminals.length && shiftReq.terminals.every((t) => t.effective),
      receipt: {
        receipt_width: '80mm',
        footer_message: '',
        print_font_size: 12,
        print_line_spacing: 1.2,
        ...(receipt || {}),
      },
    };
  }, [edition]);

  const save = useCallback(async (next: PosForm, prev: PosForm) => {
    if (next.requireShift !== prev.requireShift) await posApi.setShiftRequirement(next.requireShift);
    if (JSON.stringify(next.pos) !== JSON.stringify(prev.pos)) {
      const fresh = await shopApi.getPosSettings();
      await shopApi.updatePosSettings({ ...fresh, ...next.pos, default_printer_name: next.pos.default_printer_name.trim() });
    }
    if (JSON.stringify(next.receipt) !== JSON.stringify(prev.receipt)) {
      // Merge onto the stored row so Shop profile fields saved elsewhere are kept.
      const fresh = await shopApi.getReceiptSettings();
      const changed = Object.fromEntries(Object.entries(next.receipt).filter(([k, val]) => JSON.stringify(val) !== JSON.stringify(prev.receipt[k])));
      const saved = await shopApi.updateReceiptSettings({ ...fresh, ...changed });
      return { ...next, receipt: { ...next.receipt, ...saved } };
    }
  }, []);

  const form = useSettingsForm<PosForm>({ load, save, lock, canEdit, onSaved: () => toast.success('Saved'), onError: (m) => toast.error(m) });
  useRegisterSettingsForm(form);
  const v = form.value;
  const ro = !form.editable;
  const setPos = (patch: Partial<PosForm['pos']>) => form.update((p) => ({ ...p, pos: { ...p.pos, ...patch } }));
  const setReceipt = (patch: Record<string, unknown>) => form.update((p) => ({ ...p, receipt: { ...p.receipt, ...patch } }));

  const [qrReceipt, setQrReceipt] = useState<any>(null);
  useEffect(() => {
    if (v) void withMobileQr(v.receipt).then(setQrReceipt);
  }, [v]);
  const preview = useMemo(() => (v && qrReceipt ? generateReceiptHTML(sampleSale(v.receipt), qrReceipt) : ''), [v, qrReceipt]);

  const testPrint = async () => {
    if (!v) return;
    setPrinting(true);
    try {
      const o = await printTestReceipt(v.receipt);
      if (o.ok || o.needsConfirm) toast.success(`Test receipt sent to ${o.printer || v.pos.default_printer_name || 'the default printer'}`);
      else toast.error(`Not printed: ${o.reason}`);
    } catch {
      toast.error('Could not print. Check the printer, or allow pop-ups in the browser.');
    } finally {
      setPrinting(false);
    }
  };

  const header = v ? [v.receipt.shop_name, v.receipt.shop_phone].filter(Boolean).join(' · ') : '';

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <LoadState form={form} />
      {v && (
        <div className="grid max-w-[820px] grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
          <div className="grid content-start gap-3.5">
            <Field label="Paper width" htmlFor="pos-paper">
              <select id="pos-paper" className="input" disabled={ro} value={v.receipt.receipt_width || '80mm'} onChange={(e) => setReceipt({ receipt_width: e.target.value })}>
                <option value="80mm">80 mm</option>
                <option value="58mm">58 mm</option>
              </select>
            </Field>
            <Field
              label="Receipt printer (shop default)"
              htmlFor="pos-printer"
              hint="Applies to PCs without a printer override. Change this PC’s printer in Settings → Printers."
            >
              <PrinterSelect id="pos-printer" value={v.pos.default_printer_name} disabled={ro} onChange={(n) => setPos({ default_printer_name: n })} />
            </Field>
            <CheckRow checked={v.pos.auto_print_receipt} disabled={ro} onChange={(val) => setPos({ auto_print_receipt: val })}>
              Print automatically after each sale
            </CheckRow>
            <CheckRow checked={false} disabled onChange={() => {}} note="Not available yet" owner="WP-11">
              Open cash drawer on cash sales
            </CheckRow>
            <CheckRow checked={false} disabled onChange={() => {}} note="MyShop never sells more than is in stock" owner="WP-08">
              Allow selling below stock (negative stock)
            </CheckRow>
            {edition !== 'simple' && (
              <CheckRow checked={v.requireShift} disabled={ro} onChange={(val) => form.update((p) => ({ ...p, requireShift: val }))}>
                Require an open shift before selling (every counter)
              </CheckRow>
            )}
            <CheckRow checked={v.pos.quick_pin_enabled} disabled={ro} onChange={(val) => setPos({ quick_pin_enabled: val })}>
              Quick PIN switch at the counter (Ctrl+L)
            </CheckRow>
            <Field label="Header" htmlFor="pos-header" hint={<Link to="/settings/profile" className="text-brand hover:underline">Edit in {edition === 'cloud' ? 'Store' : 'Shop'} profile</Link>}>
              <input id="pos-header" className="input" value={header} readOnly aria-readonly />
            </Field>
            <Field label="Footer" htmlFor="pos-footer">
              <input id="pos-footer" className="input" value={v.receipt.footer_message || ''} disabled={ro} onChange={(e) => setReceipt({ footer_message: e.target.value })} />
            </Field>
            <Button type="button" variant="secondary" loading={printing} onClick={() => void testPrint()}>
              Print test receipt
            </Button>
            <MoreReceiptOptions
              receipt={v.receipt}
              showMobileQr={hasFeature('mobileOrders')}
              readOnly={ro}
              onReceipt={setReceipt}
            />
          </div>
          <Card title="Preview" padding="sm" className="self-start">
            <div className="mx-auto overflow-hidden rounded-sm border border-border bg-white" style={{ width: v.receipt.receipt_width === '58mm' ? '58mm' : '80mm', maxWidth: '100%' }}>
              {preview && <iframe key={hashKey(preview)} title="Receipt preview" srcDoc={preview} className="block h-[440px] w-full border-0 bg-white" />}
            </div>
          </Card>
        </div>
      )}
      {v && (
        <div className="mt-4 max-w-[820px]">
          <Card title="Sales archive" padding="sm">
            <Field label="Days of sales to load" htmlFor="rcpt-archive" hint="How many days of sales the POS Sales Archive loads (1–3650)." className="max-w-xs">
              <input
                id="rcpt-archive"
                type="number"
                min={1}
                max={3650}
                className="input tabular-nums"
                disabled={ro}
                value={v.pos.archive_history_days}
                onChange={(e) => setPos({ archive_history_days: Math.min(3650, Math.max(1, parseInt(e.target.value, 10) || 30)) })}
              />
            </Field>
          </Card>
        </div>
      )}
      {v && <SettingsFooter form={form} />}
      <MyPinCard />
    </div>
  );
}
