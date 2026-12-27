import { shopApi, procurementApi, dataApi, type ImportRowError } from '../../../services/shopApi';
import { downloadExport, parseExcelFile, type DataType } from '../../../services/dataExportImport';
import { settingsApi } from '../settingsApi';

/**
 * Calendar date of a DATE/TIMESTAMP value from the API. The pg driver turns a stored date such as
 * 2026-09-25 into that day's midnight in the API process's timezone and the API sends it in UTC
 * (2026-09-24T19:00:00Z from a Karachi server), so cutting the ISO string gave the day before. Format
 * the instant in the server's timezone (GET /shop/settings/general → serverTimeZone) instead.
 */
export function calendarDate(v: unknown, serverTimeZone?: string): string {
  if (v == null || v === '') return '';
  const s = String(v);
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', { timeZone: serverTimeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return s.slice(0, 10);
  }
}

async function serverZone(): Promise<string | undefined> {
  try {
    return (await settingsApi.getGeneral()).serverTimeZone;
  } catch {
    return undefined;
  }
}

/** Excel import / export per data kind (moved unchanged from components/shop/settings/DataExportImportSection). */
export type DataKind = 'skus' | 'inventory' | 'bills' | 'payments';

export interface ImportOutcome {
  ok: boolean;
  imported: number;
  errors: ImportRowError[];
  created: string[];
  warnings: ImportRowError[];
}

/** Builds and downloads the Excel file; returns how many rows it holds (0 = nothing to export, no file). */
export async function exportKind(kind: DataKind): Promise<number> {
  const rows = await exportRows(kind);
  if (rows.length) downloadExport(kind, rows);
  return rows.length;
}

async function exportRows(kind: DataKind): Promise<any[]> {
  if (kind === 'skus') {
    const [data, cats] = await Promise.all([shopApi.getProducts(), shopApi.getShopCategories().catch(() => [])]);
    // WP-20 (D13): exported items keep their categories — names, so the file imports into any shop.
    const catName = new Map((Array.isArray(cats) ? cats : []).map((c: any) => [c.id, c.name]));
    const rows = (Array.isArray(data) ? data : []).map((p: any) => ({
      Name: p.name,
      SKU: p.sku,
      Barcode: p.barcode ?? '',
      Category: catName.get(p.category_id) ?? '',
      Subcategory: catName.get(p.subcategory_id) ?? '',
      Unit: p.unit ?? 'pcs',
      'Cost Price': p.cost_price ?? 0,
      'Retail Price': p.retail_price ?? 0,
      'Tax Rate (%)': p.tax_rate ?? 0,
      'Reorder Point': p.reorder_point ?? 10,
    }));
    return rows;
  } else if (kind === 'inventory') {
    const data = await shopApi.getInventory();
    const rows = (Array.isArray(data) ? data : []).map((i: any) => ({
      SKU: i.sku,
      'Warehouse Code': i.warehouse_name ?? 'MAIN',
      Quantity: i.quantity_on_hand ?? 0,
    }));
    return rows;
  } else if (kind === 'bills') {
    const [bills, tz] = await Promise.all([procurementApi.getPurchaseBills(), serverZone()]);
    const rows: any[] = [];
    for (const b of Array.isArray(bills) ? bills : []) {
      const full = await procurementApi.getPurchaseBillById(b.id).catch(() => null);
      const items = full?.items ?? [];
      const head = {
        'Bill Number': b.bill_number,
        'Bill Date': calendarDate(b.bill_date, tz),
        'Due Date': calendarDate(b.due_date, tz),
        'Supplier Name': b.supplier_name ?? '',
      };
      if (items.length === 0) rows.push({ ...head, SKU: '', Quantity: '', 'Unit Cost': '', 'Tax Amount': '', Subtotal: '' });
      else
        items.forEach((it: any) =>
          rows.push({
            ...head,
            SKU: it.sku ?? '',
            Quantity: it.quantity ?? 0,
            'Unit Cost': it.unit_cost ?? 0,
            'Tax Amount': it.tax_amount ?? 0,
            Subtotal: it.subtotal ?? 0,
          })
        );
    }
    return rows;
  } else {
    const [payments, tz] = await Promise.all([procurementApi.getSupplierPayments(), serverZone()]);
    const rows = (Array.isArray(payments) ? payments : []).map((p: any) => ({
      'Supplier Name': p.supplier_name ?? '',
      'Payment Date': calendarDate(p.payment_date, tz),
      Amount: p.amount ?? 0,
      'Payment Method': p.payment_method ?? 'Cash',
      'Bank Account Name': '',
      Reference: p.reference ?? '',
      Notes: p.notes ?? '',
      'Bill Number': '',
      'Amount Allocated': '',
    }));
    return rows;
  }
}

export async function importKind(kind: DataKind, file: File): Promise<ImportOutcome> {
  const empty = { imported: 0, created: [], warnings: [] };
  let rows: any[];
  try {
    rows = await parseExcelFile(file);
  } catch (e: any) {
    return { ok: false, ...empty, errors: [{ row: 0, message: e?.message || 'Could not read the file. Use an Excel (.xlsx) file.' }] };
  }
  if (!rows.length) {
    return { ok: false, ...empty, errors: [{ row: 1, message: 'No data rows found. The first row must hold the headers and data starts on row 2.' }] };
  }
  try {
    const r =
      kind === 'skus'
        ? await dataApi.importSkus(rows)
        : kind === 'inventory'
          ? await dataApi.importInventory(rows)
          : kind === 'bills'
            ? await dataApi.importBills(rows)
            : await dataApi.importPayments(rows);
    return r.success
      ? { ok: true, imported: r.imported ?? 0, errors: [], created: r.categoriesCreated ?? [], warnings: r.warnings ?? [] }
      : { ok: false, ...empty, errors: r.errors || [] };
  } catch (e: any) {
    return { ok: false, ...empty, errors: [{ row: 0, message: e?.message || 'Import failed' }] };
  }
}

export type { DataType };
