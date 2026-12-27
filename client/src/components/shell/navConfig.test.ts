import { describe, expect, it } from 'vitest';
import { editionHasFeature, type Edition } from '../../shared/editionFeatures';
import { navFor, navRoutesFor, titleForPath } from './navConfig';

const has = (edition: Edition) => (f: Parameters<typeof editionHasFeature>[1]) => editionHasFeature(edition, f);
const labels = (edition: Edition, role: string) =>
  navFor(edition, role, has(edition)).map((s) => `${s.label}: ${s.items.map((i) => i.label).join(', ')}`);

describe('navFor — edition × role matrix (WP-07 plan §4)', () => {
  it('simple', () => {
    expect(labels('simple', 'admin')).toEqual([
      'Sell: Dashboard, Sell, Sales & Returns, Khata',
      'Stock: Inventory, Purchases',
      'Money: Expenses, Day Summary, Accounting, Approvals',
      'Insights: Reports',
      'System: Settings',
    ]);
    expect(labels('simple', 'accountant')).toEqual([
      'Sell: Dashboard, Sales & Returns, Khata',
      'Stock: Purchases',
      'Money: Expenses, Day Summary, Accounting, Approvals',
      'Insights: Reports',
      'System: Settings',
    ]);
    // WP-21 (brief §4.1): Day Summary replaces My Shift and Shifts in Simple.
    expect(labels('simple', 'pos_cashier')).toEqual(['Sell: Sell, Sales & Returns, Khata', 'Money: Day Summary', 'System: Settings']);
  });

  it('network: per-counter shifts instead of Day Summary, and the POS label', () => {
    expect(labels('network', 'admin')[0]).toBe('Sell: Dashboard, POS, Sales & Returns, Khata');
    expect(labels('network', 'pos_cashier')).toEqual(['Sell: My Shift, POS, Sales & Returns, Khata', 'System: Settings']);
    expect(labels('network', 'accountant')).toEqual([
      'Sell: Dashboard, Sales & Returns, Khata',
      'Stock: Purchases',
      'Money: Expenses, Shifts & Day Close, Accounting, Approvals',
      'Insights: Reports',
      'System: Settings',
    ]);
  });

  it('cloud keeps every cloud module, grouped', () => {
    expect(labels('cloud', 'admin')).toEqual([
      'Sell: Dashboard, POS, Sales & Returns, Order Center, Khata',
      'Customers: Loyalty, Offers, Customer Feedback',
      'Stock: Inventory, Purchases, Recipes',
      'Money: Expenses, Shifts & Day Close, Accounting, Approvals',
      'Insights: Reports, Analytics, Forecasting',
      'Organisation: Multi-Store, Settings',
    ]);
    expect(labels('cloud', 'pos_cashier')).toEqual([
      'Sell: My Shift, POS, Sales & Returns, Order Center, Khata',
      'Customers: Customer Feedback',
      'Organisation: Settings',
    ]);
  });

  it("cloud route set equals main's sidebar routes (only labels/grouping changed)", () => {
    const mainRoutes = [
      '/', '/cashier-dashboard', '/pos', '/sales-returns', '/order-center', '/offers', '/recipes', '/inventory',
      '/procurement', '/loyalty', '/customer-feedback', '/khata', '/multi-store', '/shifts', '/analytics',
      '/dashboard/reports', '/accounting', '/expenses', '/forecast', '/settings',
      '/approvals', // WP-17: corrections waiting for approval (owner and accountant)
    ];
    expect([...navRoutesFor('cloud', has('cloud'))].sort()).toEqual([...mainRoutes].sort());
  });

  it('offline editions never link to cloud-only pages', () => {
    const cloudOnly = ['/order-center', '/offers', '/recipes', '/loyalty', '/customer-feedback', '/multi-store', '/analytics', '/forecast'];
    for (const edition of ['simple', 'network'] as const) {
      for (const route of navRoutesFor(edition, has(edition))) expect(cloudOnly).not.toContain(route);
    }
  });
});

describe('titleForPath', () => {
  const sections = navFor('network', 'admin', has('network'));
  it('uses the longest matching nav path', () => {
    expect(titleForPath('/', sections)).toBe('Dashboard');
    expect(titleForPath('/sales-returns/new', sections)).toBe('Sales & Returns');
    expect(titleForPath('/dashboard/reports/sales/x', sections)).toBe('Reports');
    expect(titleForPath('/inventory', sections)).toBe('Items & Stock');
    expect(titleForPath('/nope', sections)).toBeNull();
  });
});
