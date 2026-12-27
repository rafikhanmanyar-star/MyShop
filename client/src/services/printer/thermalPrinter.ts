import { generateReceiptHTML } from '../receipt/receiptBuilder';
import type { ReceiptSettings, ReceiptSaleData } from '../receipt/receiptBuilder';
import QRCode from 'qrcode';
import { canPrintSilently, getPrintMethod, printDocument, type PrintOutcome } from './printDocument';

export interface ReceiptData {
  storeName?: string;
  storeAddress?: string;
  storePhone?: string;
  taxId?: string;
  logoUrl?: string | null;
  receiptNumber?: string;
  date?: string;
  time?: string;
  cashier?: string;
  shiftNumber?: string;
  customer?: string;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: number;
    total: number;
    discount?: number;
    taxAmount?: number;
  }>;
  subtotal: number;
  discount: number;
  tax: number;
  /** WP-08-Q6: the prices include the tax (printed as "included"). */
  taxInclusive?: boolean;
  salesTaxRegistered?: boolean;
  total: number;
  payments: Array<{ method: string; amount: number; reference?: string }>;
  change?: number;
  footer?: string;
  reprint_count?: number;
  barcode_value?: string | null;
  transactionId?: string;
  [key: string]: any;
}

export interface ThermalPrinter {
  print: (data: ReceiptData) => Promise<boolean>;
  printReceipt: (data: ReceiptData) => Promise<boolean>;
  testPrint: () => Promise<boolean>;
  [key: string]: any;
}

declare global {
  interface Window {
    electronAPI?: {
      printReceiptSilent?: (html: string, printerName?: string) => Promise<boolean>;
      printDocumentGuarded?: (html: string, printerName?: string, timeoutMs?: number) => Promise<PrintOutcome>;
      getAppVersion?: () => Promise<string>;
      openLogsFolder?: () => Promise<void>;
      checkForUpdates?: () => Promise<void>;
      getUpdateChannel?: () => Promise<'cloud' | 'manual'>;
      getDeviceInfo?: () => Promise<{ deviceId: string | null; deviceName: string; mode: string | null } | null>;
      onUpdateStatus?: (cb: (payload: { status: string; message?: string; version?: string; percent?: number }) => void) => () => void;
      startUpdateDownload?: () => Promise<void>;
      quitAndInstall?: () => Promise<void>;
    };
  }
}

function buildReceiptSaleData(data: ReceiptData): ReceiptSaleData {
  return {
    storeName: data.storeName,
    storeAddress: data.storeAddress,
    storePhone: data.storePhone,
    taxId: data.taxId,
    logoUrl: data.logoUrl,
    receiptNumber: data.receiptNumber,
    date: data.date,
    time: data.time,
    cashier: data.cashier,
    shiftNumber: data.shiftNumber,
    customer: data.customer,
    items: data.items.map((item: any) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      total: item.total,
      discount: item.discount,
      taxAmount: item.taxAmount,
    })),
    subtotal: data.subtotal,
    discount: data.discount,
    tax: data.tax,
    taxInclusive: data.taxInclusive,
    salesTaxRegistered: data.salesTaxRegistered,
    total: data.total,
    payments: data.payments.map((p: any) => ({ method: p.method, amount: p.amount, reference: p.reference })),
    change: data.change,
    reprint_count: data.reprint_count,
    barcode_value: data.barcode_value,
    transactionId: data.transactionId,
  };
}

export function createThermalPrinter(config?: { receiptSettings?: ReceiptSettings | null; printSettings?: any }): ThermalPrinter {
  const receiptSettings: ReceiptSettings | null = config?.receiptSettings ?? null;
  let lastOutcome: PrintOutcome | null = null;

  const printReceipt = async (data: ReceiptData): Promise<boolean> => {
    try {
      const saleData = buildReceiptSaleData(data);
      const settings: ReceiptSettings = {
        ...receiptSettings,
        footer_message: receiptSettings?.footer_message ?? data.footer ?? null,
      };
      if (settings.show_mobile_url_qr && settings.mobile_order_url) {
        try {
          settings.mobile_qr_data_url = await QRCode.toDataURL(settings.mobile_order_url, { width: 200, margin: 1 });
        } catch (_) {
          settings.mobile_qr_data_url = null;
        }
      }
      // 1.2.14: the document is built for HOW it will be printed. Silent (desktop default): it declares its paper width and is only as tall as
      // its content, and the app sends the page size. Dialog (this PC chose it, or a browser): exactly the v1.1.33 document and path.
      const silent = canPrintSilently() && (await getPrintMethod()) === 'silent';
      const html = generateReceiptHTML(saleData, settings, { target: silent ? 'silent' : 'dialog' });

      // WP-11: desktop app → guarded silent print (never a hidden dialog); browser or "Windows dialog" → print dialog.
      const outcome = await printDocument(html, (data as any).printerName ?? null, undefined, silent ? 'silent' : 'dialog');
      lastOutcome = outcome;
      return outcome.ok || !!outcome.needsConfirm;
    } catch (err) {
      console.error('Failed to print receipt:', err);
      return false;
    }
  };

  const testPrint = async () => {
    return printReceipt({
      storeName: 'Test Store',
      storeAddress: '123 Test St',
      storePhone: '021-1234567',
      receiptNumber: 'TEST-001',
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString(),
      items: [
        { name: 'Test Item 1', quantity: 1, unitPrice: 100, total: 100 },
        { name: 'Test Item 2', quantity: 2, unitPrice: 50, total: 100 },
      ],
      subtotal: 200,
      discount: 0,
      tax: 0,
      total: 200,
      payments: [{ method: 'Cash', amount: 200 }],
      footer: 'Browser Test Print',
      barcode_value: 'SALE|T01|TEST-001',
    });
  };

  /** The outcome of the last print from this printer (why it failed), for the POS message. */
  const lastPrintOutcome = () => lastOutcome;
  return { print: printReceipt, printReceipt, testPrint, lastPrintOutcome };
}
