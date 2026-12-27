import type { EditionFeature } from '../../shared/editionFeatures';
import type { Edition } from '../../shared/editionFeatures';
import type { ResolvedNavSection, Role } from './navConfig';
import { settingsNav, settingsPath } from '../../pages/settings/settingsSections';

/** Command palette entries: "Go to" (from the visible nav) and quick actions (role/edition filtered). */
export interface PaletteCommand {
  id: string;
  group: 'Recent' | 'Go to' | 'Actions';
  label: string;
  hint?: string;
  keywords?: string;
  path: string;
  /** Page-level action name handled by `useShellAction` on the target page. */
  action?: string;
}

interface ActionDef {
  id: string;
  label: string;
  keywords: string;
  path: string;
  action?: string;
  roles: Role[];
  feature?: EditionFeature;
}

export const PALETTE_ACTIONS: ActionDef[] = [
  { id: 'new-sale', label: 'New sale', keywords: 'pos sell checkout bill', path: '/pos', roles: ['admin', 'pos_cashier'] },
  { id: 'receive-khata', label: 'Receive khata payment', keywords: 'credit customer payment udhaar', path: '/khata', action: 'receive', roles: ['admin', 'accountant', 'pos_cashier'] },
  { id: 'add-product', label: 'Add product', keywords: 'item sku inventory new', path: '/inventory', action: 'new-item', roles: ['admin'] },
  { id: 'new-bill', label: 'New purchase bill', keywords: 'supplier purchase stock in', path: '/procurement', action: 'new-bill', roles: ['admin', 'accountant'] },
  { id: 'add-expense', label: 'Add expense', keywords: 'cost spend cash out', path: '/expenses', action: 'new', roles: ['admin', 'accountant'] },
];

export function buildCommands(sections: ResolvedNavSection[], role: string | undefined, has: (f: EditionFeature) => boolean): PaletteCommand[] {
  const goTo: PaletteCommand[] = sections.flatMap((s) =>
    s.items.map((i) => ({ id: `nav:${i.id}`, group: 'Go to' as const, label: i.label, hint: s.label, keywords: i.title, path: i.path }))
  );
  const actions: PaletteCommand[] = PALETTE_ACTIONS.filter(
    (a) => (!role || a.roles.includes(role as Role)) && (!a.feature || has(a.feature))
  ).map((a) => ({ id: `act:${a.id}`, group: 'Actions' as const, label: a.label, keywords: a.keywords, path: a.path, action: a.action }));
  return [...actions, ...goTo];
}

/** One "Settings › <section>" entry per section this role sees in this edition (WP-10). */
export function settingsCommands(edition: Edition, role: string | undefined): PaletteCommand[] {
  return settingsNav(edition, role).flatMap((g) =>
    g.items.map((i) => ({
      id: `settings:${i.id}`,
      group: 'Go to' as const,
      label: `Settings › ${i.label}`,
      hint: 'Settings',
      keywords: `settings ${g.label} ${i.id}`,
      path: settingsPath(i.id),
    }))
  );
}

/** Subsequence match with a preference for word starts; 0 = no match. */
export function matchScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t.startsWith(q)) return 100;
  const wordStart = t.split(/[\s&/-]+/).some((w) => w.startsWith(q));
  if (wordStart) return 80;
  if (t.includes(q)) return 60;
  let ti = 0;
  for (const ch of q) {
    ti = t.indexOf(ch, ti);
    if (ti === -1) return 0;
    ti += 1;
  }
  return 20;
}

export function filterCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  if (!query.trim()) return commands;
  return commands
    .map((c) => ({ c, s: Math.max(matchScore(query, c.label), matchScore(query, c.keywords ?? '') * 0.6) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
}

const recentKey = (userId: string | undefined) => `myshop.palette.recent.${userId ?? 'anon'}`;

export function readRecent(userId: string | undefined): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(recentKey(userId)) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 5) : [];
  } catch {
    return [];
  }
}

export function pushRecent(userId: string | undefined, id: string) {
  try {
    const next = [id, ...readRecent(userId).filter((x) => x !== id)].slice(0, 5);
    localStorage.setItem(recentKey(userId), JSON.stringify(next));
  } catch {
    /* private mode */
  }
}
