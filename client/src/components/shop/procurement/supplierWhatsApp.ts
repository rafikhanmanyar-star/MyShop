/** WhatsApp payment confirmation for a supplier (moved unchanged from the purchase bills section). */
import { normalizeWhatsAppPhone, openWhatsAppTextMessage } from '../../../services/procurement/purchaseOrderPdf';
import { showProcurementToast } from './utils/showProcurementToast';

/** Match UUID-shaped strings so we don't put internal DB ids in vendor-facing WhatsApp text. */
export function isUuidString(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
}

export function paymentConfirmationDisplayDate(ymd: string): string {
  const t = String(ymd ?? '').trim().slice(0, 10);
  if (!t) return '—';
  const d = new Date(`${t}T12:00:00`);
  if (Number.isNaN(d.getTime())) return t;
  return d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

/** Mobile / WhatsApp from vendor master row (Shop → vendors API). */
export function vendorRecordContactPhone(raw: Record<string, unknown> | undefined | null): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const keys = ['contact_no', 'contactNo', 'phone', 'mobile', 'whatsapp', 'whatsapp_no', 'whatsappNo'] as const;
  for (const k of keys) {
    const val = raw[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function resolveVendorWhatsAppPhone(supplierId: string, vendorsFromApi: any[]): string | undefined {
  if (!supplierId) return undefined;
  const row = vendorsFromApi.find((x: any) => String(x?.id) === supplierId);
  return vendorRecordContactPhone(row as Record<string, unknown>);
}

/**
 * Pre-written confirmation sent to the vendor’s configured WhatsApp / mobile number.
 */
export function buildSupplierPaymentConfirmationMessage(opts: {
  vendorName: string;
  currency: string;
  amount: number;
  paymentDateYmd: string;
  paymentMethod: string;
  bankLabel?: string;
  reference?: string;
  appliedToBills?: string;
  notes?: string;
  shopName?: string;
  pendingOfflineNote?: boolean;
  localSyncRef?: string;
  externalPaymentRef?: string;
}): string {
  const vendor = String(opts.vendorName || 'Supplier').trim();
  const amountStr = opts.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dateStr = paymentConfirmationDisplayDate(opts.paymentDateYmd);
  const methodLine = `${opts.paymentMethod}${opts.bankLabel ? ` — ${opts.bankLabel}` : ''}`.trim();

  const lines: string[] = [
    '*Payment confirmation*',
    '',
    `Dear ${vendor},`,
    '',
    'We confirm the following supplier payment has been recorded on our side:',
    '',
    `• Amount: ${opts.currency} ${amountStr}`,
    `• Payment date: ${dateStr}`,
    `• Method: ${methodLine || '—'}`,
  ];

  if (opts.reference?.trim()) lines.push(`• Our reference: ${opts.reference.trim()}`);
  if (opts.appliedToBills?.trim()) lines.push(`• Applied to: ${opts.appliedToBills.trim()}`);
  if (opts.notes?.trim()) lines.push(`• Notes: ${opts.notes.trim()}`);
  if (opts.externalPaymentRef?.trim()) lines.push(`• Payment ref: ${opts.externalPaymentRef.trim()}`);

  lines.push('', 'Please let us know if this does not match your records.');

  const shop = String(opts.shopName ?? '').trim();
  lines.push('', shop ? `Kind regards,\n${shop}` : 'Kind regards');

  if (opts.pendingOfflineNote) {
    lines.push(
      '',
      '_Note: This payment was saved on our device first; if you do not see it in your system yet, it should appear once our records have fully synced._'
    );
  }
  if (opts.localSyncRef?.trim()) {
    lines.push('', `Pending sync ref: ${opts.localSyncRef.trim()}`);
  }

  return lines.join('\n');
}

export function openSupplierPaymentConfirmationWhatsApp(message: string, phoneRaw: string | undefined): void {
  if (!normalizeWhatsAppPhone(phoneRaw)) {
    showProcurementToast(
      'This vendor has no valid mobile or WhatsApp number on file. Add one in the vendor directory, then try again.',
      'error'
    );
    return;
  }
  openWhatsAppTextMessage(message, phoneRaw);
}
