/**
 * WP-20 — Categories tab Import / Export. JSON keeps today's format (`{ version, exportedAt, categories }`);
 * Excel adds a sheet with one row per category (Main, Sub, Icon URL, POS tiles, Reports, Mobile app).
 * Import matches names case-insensitively under the same parent and creates only what is missing, so running
 * the same file twice changes nothing ("N created · M already existed").
 */
import * as XLSX from 'xlsx';
import { shopApi, type ShopProductCategory } from '../../../../services/shopApi';
import { buildTree, type CategoryRecord } from '../../../categories/categoryTree';

const EXPORT_VERSION = 2;

export interface ImportPlanRow {
  main: string;
  sub?: string;
}

export function exportJson(rows: CategoryRecord[]): Blob {
  const payload = { version: EXPORT_VERSION, exportedAt: new Date().toISOString(), categories: rows };
  return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
}

export function exportExcel(rows: CategoryRecord[], filename: string): void {
  const tree = buildTree(rows);
  const flag = (b?: boolean) => (b === false ? 'no' : 'yes');
  const aoa: (string | number)[][] = [['Main', 'Sub', 'Icon URL', 'POS tiles', 'Reports', 'Mobile app']];
  for (const m of tree) {
    aoa.push([m.name, '', m.mobile_icon_url ?? '', flag(m.show_on_pos), flag(m.show_on_reports), flag(m.show_on_mobile)]);
    for (const s of m.subs) aoa.push([m.name, s.name, s.mobile_icon_url ?? '', flag(s.show_on_pos), flag(s.show_on_reports), flag(s.show_on_mobile)]);
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Categories');
  XLSX.writeFile(wb, filename, { bookType: 'xlsx' });
}

/** Parse a JSON export (either format) or an Excel sheet into main/sub name pairs. */
export async function parseImportFile(file: File): Promise<ImportPlanRow[]> {
  if (/\.json$/i.test(file.name) || file.type === 'application/json') {
    const data = JSON.parse(await file.text());
    const list: ShopProductCategory[] = Array.isArray(data) ? data : data?.categories;
    if (!Array.isArray(list)) throw new Error('Invalid file: expected a categories array.');
    const byId = new Map(list.map((c) => [c.id, c]));
    return list
      .filter((c) => (c.name || '').trim())
      .map((c) => (c.parent_id ? { main: (byId.get(c.parent_id)?.name || '').trim(), sub: c.name.trim() } : { main: c.name.trim() }))
      .filter((r) => r.main);
  }
  const wb = XLSX.read(await file.arrayBuffer());
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
  return rows
    .map((r) => ({ main: String(r.Main ?? r.main ?? r.Category ?? '').trim(), sub: String(r.Sub ?? r.sub ?? r.Subcategory ?? '').trim() || undefined }))
    .filter((r) => r.main);
}

/** Pure: which names are new given the current tree (case-insensitive, same parent). */
export function planImport(existing: CategoryRecord[], rows: ImportPlanRow[]) {
  const tree = buildTree(existing);
  const key = (s: string) => s.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  const mains = new Map(tree.map((m) => [key(m.name), m]));
  const newMains = new Set<string>();
  const newSubs = new Map<string, Set<string>>();
  let existed = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    const mk = key(r.main);
    if (!seen.has(mk)) {
      seen.add(mk);
      if (mains.has(mk)) existed++;
      else newMains.add(r.main.trim());
    }
    if (!r.sub) continue;
    const sk = `${mk}\u0000${key(r.sub)}`;
    if (seen.has(sk)) continue;
    seen.add(sk);
    const main = mains.get(mk);
    if (main && main.subs.some((s) => key(s.name) === key(r.sub!))) existed++;
    else {
      const set = newSubs.get(r.main.trim()) ?? new Set<string>();
      set.add(r.sub.trim());
      newSubs.set(r.main.trim(), set);
    }
  }
  return { newMains: [...newMains], newSubs, existed, mainIdByKey: new Map([...mains].map(([k, m]) => [k, m.id])) };
}

export async function runImport(existing: CategoryRecord[], rows: ImportPlanRow[]): Promise<{ created: number; existed: number }> {
  const plan = planImport(existing, rows);
  const key = (s: string) => s.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  const ids = plan.mainIdByKey;
  let created = 0;
  for (const name of plan.newMains) {
    const { id } = await shopApi.createShopCategory({ name, parentId: null });
    ids.set(key(name), id);
    created++;
  }
  for (const [main, subs] of plan.newSubs) {
    const parentId = ids.get(key(main));
    if (!parentId) continue;
    for (const name of subs) {
      await shopApi.createShopCategory({ name, parentId });
      created++;
    }
  }
  return { created, existed: plan.existed };
}

