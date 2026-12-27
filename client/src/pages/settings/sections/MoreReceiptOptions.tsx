import React from 'react';
import { CheckRow, Field } from '../SettingsKit';

/**
 * Receipt options that exist today but are not in the prototype's POS form (margins, barcode,
 * font, field visibility). Kept under a collapsed "More receipt options" so no
 * function is lost (counted deviation in the WP-10 report).
 */
export default function MoreReceiptOptions({
  receipt,
  showMobileQr,
  readOnly,
  onReceipt,
}: {
  receipt: any;
  showMobileQr: boolean;
  readOnly: boolean;
  onReceipt: (patch: Record<string, unknown>) => void;
}) {
  const num = (key: string, fallback: number, min: number, max: number) => ({
    type: 'number' as const,
    min,
    max,
    step: 0.5,
    className: 'input tabular-nums',
    disabled: readOnly,
    value: String(receipt[key] ?? fallback),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = parseFloat(e.target.value);
      onReceipt({ [key]: Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback });
    },
  });
  const flags: [string, string][] = [
    ['show_logo', 'Logo'],
    ['show_barcode', 'Barcode'],
    ['show_tax_breakdown', 'Tax breakdown'],
    ['show_cashier_name', 'Cashier name'],
    ['show_shift_number', 'Shift number'],
    ...(showMobileQr ? ([['show_mobile_url_qr', 'Mobile order QR']] as [string, string][]) : []),
  ];

  return (
    <details className="group mt-1 rounded-md border border-border bg-surface-1">
      <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-fg-muted marker:text-fg-subtle">More receipt options</summary>
      <div className="grid grid-cols-2 gap-3 border-t border-border p-3">
        <div className="col-span-2 flex flex-wrap gap-x-5 gap-y-2">
          <span className="w-full text-meta font-medium text-fg-muted">Show on the receipt</span>
          {flags.map(([key, text]) => (
            <CheckRow key={key} checked={!!receipt[key]} disabled={readOnly} onChange={(v) => onReceipt({ [key]: v })}>
              {text}
            </CheckRow>
          ))}
        </div>
        <Field label="Barcode type" htmlFor="rcpt-barcode-type">
          <select
            id="rcpt-barcode-type"
            className="input"
            disabled={readOnly}
            value={receipt.barcode_type || 'CODE128'}
            onChange={(e) => onReceipt({ barcode_type: e.target.value })}
          >
            <option value="CODE128">CODE128</option>
            <option value="CODE39">CODE39</option>
            <option value="EAN13">EAN13</option>
          </select>
        </Field>
        <Field label="Barcode position" htmlFor="rcpt-barcode-pos">
          <select
            id="rcpt-barcode-pos"
            className="input"
            disabled={readOnly}
            value={receipt.barcode_position || 'footer'}
            onChange={(e) => onReceipt({ barcode_position: e.target.value })}
          >
            <option value="header">Header</option>
            <option value="footer">Footer</option>
          </select>
        </Field>
        <Field label="Font size (px)" htmlFor="rcpt-font-size">
          <select
            id="rcpt-font-size"
            className="input"
            disabled={readOnly}
            value={String(receipt.print_font_size ?? 12)}
            onChange={(e) => onReceipt({ print_font_size: parseInt(e.target.value, 10) })}
          >
            {[10, 11, 12, 13, 14, 15, 16, 17, 18].map((px) => (
              <option key={px} value={px}>
                {px}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Line height" htmlFor="rcpt-line">
          <input id="rcpt-line" {...num('print_line_spacing', 1.2, 1, 2)} step={0.05} />
        </Field>
        <Field label="Margin top (mm)" htmlFor="rcpt-mt">
          <input id="rcpt-mt" {...num('margin_top_mm', 2, 0, 25)} />
        </Field>
        <Field label="Margin bottom (mm)" htmlFor="rcpt-mb">
          <input id="rcpt-mb" {...num('margin_bottom_mm', 2, 0, 25)} />
        </Field>
        <Field label="Margin left (mm)" htmlFor="rcpt-ml">
          <input id="rcpt-ml" {...num('margin_left_mm', 2, 0, 25)} />
        </Field>
        <Field label="Margin right (mm)" htmlFor="rcpt-mr">
          <input id="rcpt-mr" {...num('margin_right_mm', 4, 0, 25)} />
        </Field>
      </div>
    </details>
  );
}
