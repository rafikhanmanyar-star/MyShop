/**
 * WP-12 / D3: the portable MyShop export (.zip): items + pictures + customers + khata + stock (+ optional sale history).
 * Export: owner and accountant, every edition. Import: owner, Simple / Network Main PC, into a new empty shop
 * (the server makes a backup first and checks the whole file before writing anything).
 */
import { apiClient } from './apiClient';

export interface PortableImportResult {
  imported: { categories: number; items: number; pictures: number; stock: number; customers: number; khata: number };
  warnings: string[];
  backup: string;
  salesHistoryNotImported: number | null;
}

/** Download the export and hand it to the person as a file. Returns the file name. */
export async function downloadPortableExport(includeSales: boolean): Promise<string> {
  const blob = await apiClient.getBlob(`/shop/data/export/portable${includeSales ? '?sales=1' : ''}`);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const name = `myshop-export_${stamp}.zip`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return name;
}

export function importPortableExport(file: File): Promise<PortableImportResult> {
  return apiClient.post<PortableImportResult>('/shop/data/import/portable', file, { headers: { 'Content-Type': 'application/zip' } });
}
