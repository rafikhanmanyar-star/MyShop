/**
 * Report catalogue model: the rail categories, the cards (server catalogue plus the built-in workspaces such as the
 * executive dashboard) and the pure helpers the catalogue page uses (rail counts, search, pinned-first ordering).
 */
import type { ReportCatalogEntry } from '../../../services/reportsApi';
import type { Edition } from '../../../shared/editionFeatures';
import { editionHasReport } from '../../../shared/editionFeatures';
import type { ReportCategoryId } from '../../../types/reports';

export interface RailCategory {
  id: ReportCategoryId;
  label: string;
}

/** Rail order and labels (prototype RCATS). */
export const RAIL_CATEGORIES: RailCategory[] = [
  { id: 'executive', label: 'Executive Dashboard' },
  { id: 'sales', label: 'Sales' },
  { id: 'inventory', label: 'Inventory' },
  { id: 'financial', label: 'Financial' },
  { id: 'customers', label: 'Customers' },
  { id: 'suppliers', label: 'Suppliers' },
  { id: 'cash_shift', label: 'Cash & Shift' },
  { id: 'audit', label: 'Audit & Security' },
  { id: 'multi_branch', label: 'Multi-Branch' },
  { id: 'restaurant', label: 'Restaurant & Delivery' },
  { id: 'ai', label: 'AI Insights' },
  { id: 'custom', label: 'Custom Reports' },
];

export function categoryLabel(id: string): string {
  return RAIL_CATEGORIES.find((c) => c.id === id)?.label ?? id;
}

/** Built-in workspaces opened at `/dashboard/reports/view/:panel` (not rows from the server catalogue). */
export type PanelId = 'executive' | 'audit' | 'ai' | 'custom';

export interface CatalogueItem {
  /** Stable key used for pins: `category/slug` or `view/panel`. */
  key: string;
  category: ReportCategoryId;
  title: string;
  description: string;
  /** Route under /dashboard/reports (without the query string). */
  path: string;
  panel?: PanelId;
}

export interface CataloguePermissions {
  canAudit: boolean;
  canAi: boolean;
  canCustom: boolean;
}

const PANELS: { panel: PanelId; category: ReportCategoryId; title: string; description: string; perm?: keyof CataloguePermissions }[] = [
  { panel: 'executive', category: 'executive', title: 'Executive Dashboard', description: 'Sales, profit and trends on one page, with a year-to-date view.' },
  { panel: 'audit', category: 'audit', title: 'Audit summary', description: 'Voids, discounts, price overrides and risk signals at a glance.', perm: 'canAudit' },
  { panel: 'ai', category: 'ai', title: 'AI Insights', description: 'Forecasts, reorder hints and unusual activity.', perm: 'canAi' },
  { panel: 'custom', category: 'custom', title: 'Report Builder', description: 'Pick a module and columns, then save it as a template.', perm: 'canCustom' },
];

export function panelTitle(panel: string): string | null {
  return PANELS.find((p) => p.panel === panel)?.title ?? null;
}
export function panelItem(panel: string): CatalogueItem | null {
  const p = PANELS.find((x) => x.panel === panel);
  return p ? { key: `view/${p.panel}`, category: p.category, title: p.title, description: p.description, path: `view/${p.panel}`, panel: p.panel } : null;
}
export const itemKeyFor = (category: string, slug: string) => `${category}/${slug}`;

/** Server catalogue + workspaces, filtered by edition and role. Order: rail order, then catalogue order. */
export function buildCatalogue(entries: ReportCatalogEntry[], edition: Edition, perms: CataloguePermissions): CatalogueItem[] {
  const allowed = (cat: string) => (cat === 'audit' ? perms.canAudit : true) && editionHasReport(edition, cat);
  const out: CatalogueItem[] = [];
  for (const rail of RAIL_CATEGORIES) {
    if (!allowed(rail.id)) continue;
    for (const p of PANELS) {
      if (p.category !== rail.id || (p.perm && !perms[p.perm])) continue;
      out.push(panelItem(p.panel)!);
    }
    for (const e of entries) {
      if (e.category !== rail.id || !editionHasReport(edition, e.category, e.title)) continue;
      out.push({
        key: itemKeyFor(e.category, e.slug),
        category: rail.id,
        title: e.title,
        description: e.description || '',
        path: `${encodeURIComponent(e.category)}/${encodeURIComponent(e.slug)}`,
      });
    }
  }
  return out;
}

/** Rail rows: categories that have at least one card, with the count. */
export function railCounts(items: CatalogueItem[]): (RailCategory & { count: number })[] {
  return RAIL_CATEGORIES.map((c) => ({ ...c, count: items.filter((i) => i.category === c.id).length })).filter((c) => c.count > 0);
}

/** Case-insensitive search across every category (title, description, category name). */
export function searchCatalogue(items: CatalogueItem[], query: string): CatalogueItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (i) => i.title.toLowerCase().includes(q) || i.description.toLowerCase().includes(q) || categoryLabel(i.category).toLowerCase().includes(q)
  );
}

/** Pinned first (in pin order), then the rest in catalogue order. */
export function pinnedFirst(items: CatalogueItem[], pins: string[]): CatalogueItem[] {
  const pinned = pins.map((k) => items.find((i) => i.key === k)).filter((i): i is CatalogueItem => Boolean(i));
  return [...pinned, ...items.filter((i) => !pins.includes(i.key))];
}
