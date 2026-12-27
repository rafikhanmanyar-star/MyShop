import type { ComponentType } from 'react';
import {
  LayoutDashboard, ClipboardList, ShoppingCart, Undo2, LayoutGrid, Receipt, Users, Tag, MessageSquare,
  Package, Truck, ChefHat, Wallet, Clock, BookOpen, FileSpreadsheet, BarChart3, Brain, Building2, Settings, ShieldCheck, CalendarCheck,
} from 'lucide-react';
import type { Edition, EditionFeature } from '../../shared/editionFeatures';

/**
 * Sidebar navigation for every edition and role (implementation brief §4.1, prototype v11 NAV).
 * Items are gated by `feature` (shared/editionFeatures.ts) and `roles`; a section with no visible
 * items disappears. Pages that do not exist yet (Day Summary, Terminals & Network, Backup & Restore)
 * get their items when their WP lands — no dead links.
 */
export type Role = 'admin' | 'accountant' | 'pos_cashier';

export interface NavItem {
  id: string;
  path: string;
  label: string;
  /** Label override for one edition (Simple calls the POS "Sell"). */
  labelByEdition?: Partial<Record<Edition, string>>;
  icon: ComponentType<{ className?: string }>;
  roles: Role[];
  feature?: EditionFeature;
  shortcut?: string;
  title?: string;
  /** Top-bar title when it differs from the nav label (prototype v11 `TITLES`, e.g. Inventory → "Items & Stock"). */
  pageTitle?: string;
}

export interface NavSection {
  id: string;
  label: string;
  labelByEdition?: Partial<Record<Edition, string>>;
  items: NavItem[];
}

const ALL: Role[] = ['admin', 'accountant', 'pos_cashier'];
const BACK_OFFICE: Role[] = ['admin', 'accountant'];

export const NAV_SECTIONS: NavSection[] = [
  {
    id: 'sell',
    label: 'Sell',
    items: [
      { id: 'dashboard', path: '/', label: 'Dashboard', icon: LayoutDashboard, roles: BACK_OFFICE, title: 'Today at a glance — sales, cash, khata, low stock' },
      { id: 'myshift', path: '/cashier-dashboard', label: 'My Shift', icon: ClipboardList, roles: ['pos_cashier'], feature: 'shifts' },
      { id: 'pos', path: '/pos', label: 'POS', labelByEdition: { simple: 'Sell' }, icon: ShoppingCart, roles: ['admin', 'pos_cashier'], shortcut: 'F1' },
      { id: 'sales', path: '/sales-returns', label: 'Sales & Returns', icon: Undo2, roles: ALL },
      { id: 'ordercenter', path: '/order-center', label: 'Order Center', icon: LayoutGrid, roles: ['admin', 'pos_cashier'], feature: 'orderCenter', title: 'Mobile, voice, and delivery orders in one queue' },
      { id: 'khata', path: '/khata', label: 'Khata', icon: Receipt, roles: ALL, title: 'Customer credit ledger' },
    ],
  },
  {
    id: 'customers',
    label: 'Customers',
    items: [
      { id: 'loyalty', path: '/loyalty', label: 'Loyalty', icon: Users, roles: ['admin'], feature: 'loyaltyAdmin' },
      { id: 'offers', path: '/offers', label: 'Offers', icon: Tag, roles: ['admin'], feature: 'offers' },
      { id: 'feedback', path: '/customer-feedback', label: 'Customer Feedback', icon: MessageSquare, roles: ['admin', 'pos_cashier'], feature: 'customerFeedback' },
    ],
  },
  {
    id: 'stock',
    label: 'Stock',
    items: [
      { id: 'inventory', path: '/inventory', label: 'Inventory', pageTitle: 'Items & Stock', icon: Package, roles: ['admin'] },
      { id: 'purchases', path: '/procurement', label: 'Purchases', icon: Truck, roles: BACK_OFFICE, title: 'Purchase bills, suppliers and payables' },
      { id: 'recipes', path: '/recipes', label: 'Recipes', icon: ChefHat, roles: ['admin'], feature: 'recipes' },
    ],
  },
  {
    id: 'money',
    label: 'Money',
    items: [
      { id: 'expenses', path: '/expenses', label: 'Expenses', icon: Wallet, roles: BACK_OFFICE },
      // WP-21: Simple has Day Summary (one day on its one counter); Network and Cloud keep per-counter shifts.
      { id: 'day', path: '/day', label: 'Day Summary', icon: CalendarCheck, roles: ALL, feature: 'daySummary', title: 'Open the day, see its cash, close it and print the Daily Closing Report' },
      { id: 'shifts', path: '/shifts', label: 'Shifts & Day Close', icon: Clock, roles: BACK_OFFICE, feature: 'shifts' },
      { id: 'accounting', path: '/accounting', label: 'Accounting', icon: BookOpen, roles: BACK_OFFICE },
      // Corrections cashiers asked for (WP-17). Cashiers reach their own requests from the top-bar chip and their pages.
      { id: 'approvals', path: '/approvals', label: 'Approvals', icon: ShieldCheck, roles: BACK_OFFICE, feature: 'corrections', title: 'Corrections waiting for approval' },
    ],
  },
  {
    id: 'insights',
    label: 'Insights',
    items: [
      { id: 'reports', path: '/dashboard/reports', label: 'Reports', icon: FileSpreadsheet, roles: BACK_OFFICE },
      { id: 'analytics', path: '/analytics', label: 'Analytics', icon: BarChart3, roles: BACK_OFFICE, feature: 'biAnalytics' },
      { id: 'forecast', path: '/forecast', label: 'Forecasting', icon: Brain, roles: BACK_OFFICE, feature: 'forecast' },
    ],
  },
  {
    id: 'system',
    label: 'System',
    labelByEdition: { cloud: 'Organisation' },
    items: [
      { id: 'multistore', path: '/multi-store', label: 'Multi-Store', icon: Building2, roles: ['admin'], feature: 'multiStore' },
      { id: 'settings', path: '/settings', label: 'Settings', icon: Settings, roles: ALL },
    ],
  },
];

export interface ResolvedNavItem extends Omit<NavItem, 'labelByEdition'> {}
export interface ResolvedNavSection {
  id: string;
  label: string;
  items: ResolvedNavItem[];
}

/** Sections and items visible for this edition + role (pure; `has` is `hasFeature`). */
export function navFor(edition: Edition, role: string | undefined, has: (f: EditionFeature) => boolean): ResolvedNavSection[] {
  return NAV_SECTIONS.map((section) => ({
    id: section.id,
    label: section.labelByEdition?.[edition] ?? section.label,
    items: section.items
      .filter((item) => (!item.feature || has(item.feature)) && (!role || item.roles.includes(role as Role)))
      .map(({ labelByEdition, ...item }) => ({ ...item, label: labelByEdition?.[edition] ?? item.label })),
  })).filter((section) => section.items.length > 0);
}

/** Every route the nav can link to for this edition, regardless of role. */
export function navRoutesFor(edition: Edition, has: (f: EditionFeature) => boolean): string[] {
  return navFor(edition, undefined, has).flatMap((s) => s.items.map((i) => i.path));
}

/** Page title for a pathname: longest matching nav path (so /sales-returns/new → "Sales & Returns"). */
export function titleForPath(pathname: string, sections: ResolvedNavSection[]): string | null {
  let best: ResolvedNavItem | null = null;
  for (const item of sections.flatMap((s) => s.items)) {
    const matches = item.path === '/' ? pathname === '/' : pathname === item.path || pathname.startsWith(`${item.path}/`);
    if (matches && (!best || item.path.length > best.path.length)) best = item;
  }
  return best ? best.pageTitle ?? best.label : null;
}
