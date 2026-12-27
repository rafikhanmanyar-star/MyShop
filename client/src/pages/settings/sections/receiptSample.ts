import QRCode from 'qrcode';
import { getFullImageUrl } from '../../../config/apiUrl';
import type { ReceiptSaleData } from '../../../services/receipt/receiptBuilder';

/** Sample sale for the receipt preview and test print (moved from the old SettingsPage). */
export function sampleSale(receipt: any, logoUrlOverride?: string | null): ReceiptSaleData {
  return {
    storeName: receipt.shop_name || 'My Shop',
    storeAddress: receipt.shop_address || '',
    storePhone: receipt.shop_phone || '',
    taxId: receipt.tax_id || '',
    logoUrl: logoUrlOverride ?? getFullImageUrl(receipt.logo_url?.trim()) ?? receipt.logo_url ?? null,
    receiptNumber: 'S-1165',
    date: '25/09/2026',
    time: '14:02',
    cashier: 'Ali',
    shiftNumber: '14',
    customer: 'Walk-in',
    items: [
      { name: 'Tapal Danedar 190g', quantity: 2, unitPrice: 350, total: 700 },
      { name: 'Milkpak 1L', quantity: 1, unitPrice: 290, total: 290 },
    ],
    subtotal: 990,
    discount: 0,
    tax: 0,
    total: 990,
    payments: [{ method: 'Cash', amount: 1000 }],
    change: 10,
    barcode_value: 'S-1165',
  };
}

export async function withMobileQr(receipt: any): Promise<any> {
  if (!receipt?.show_mobile_url_qr || !receipt?.mobile_order_url) return receipt;
  try {
    return { ...receipt, mobile_qr_data_url: await QRCode.toDataURL(receipt.mobile_order_url, { width: 200, margin: 1 }) };
  } catch {
    return receipt;
  }
}

/** Prints the sample through the same printer path as a real sale. */
export async function printTestReceipt(receipt: any, printerName?: string | null): Promise<{ ok: boolean; reason: string | null; printer?: string | null; needsConfirm?: boolean }> {
  const { createThermalPrinter } = await import('../../../services/printer/thermalPrinter');
  const settings = await withMobileQr(receipt);
  const sale = sampleSale(receipt);
  const printer = createThermalPrinter({ receiptSettings: settings });
  const ok = await printer.printReceipt({
    ...sale,
    logoUrl: sale.logoUrl || undefined,
    footer: receipt.footer_message || undefined,
    printerName: printerName ?? undefined,
  } as any);
  // WP-11: the real outcome (why it did not print), not just "sent".
  return printer.lastPrintOutcome?.() ?? { ok, reason: ok ? null : 'The print could not start.' };
}

/** Stable key so the preview iframe remounts when its HTML changes (some browsers ignore srcDoc updates). */
export function hashKey(html: string): string {
  let h = 2166136261;
  for (let i = 0; i < html.length; i++) {
    h ^= html.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${html.length}:${h >>> 0}`;
}
