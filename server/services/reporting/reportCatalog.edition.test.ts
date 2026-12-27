import { describe, expect, it } from 'vitest';
import { REPORT_CATALOG, editionCatalog } from './reportCatalog.js';

const CLOUD_ONLY_TITLES = ['Sales by Branch', 'Stock Transfer Report', 'Loyalty Reports'];

describe('editionCatalog', () => {
  it('cloud keeps the full catalogue', () => {
    expect(editionCatalog('cloud')).toEqual(REPORT_CATALOG);
  });

  it.each(['simple', 'network'] as const)('%s drops the cloud-only categories and titles', (edition) => {
    const list = editionCatalog(edition);
    expect(list.some((e) => ['multi_branch', 'restaurant', 'ai'].includes(e.category))).toBe(false);
    expect(list.some((e) => CLOUD_ONLY_TITLES.includes(e.title))).toBe(false);
    const removed = REPORT_CATALOG.filter(
      (e) => ['multi_branch', 'restaurant', 'ai'].includes(e.category) || CLOUD_ONLY_TITLES.includes(e.title)
    );
    // b1997a6 added one standalone-only route outside the common catalogue.
    // Keep the count and verify identity and ordering of every common entry.
    const common = list.filter(e => e.slug !== 'receipt-register');
    expect(common.length).toBe(REPORT_CATALOG.length - removed.length);
    expect(common).toEqual(REPORT_CATALOG.filter(e => !removed.includes(e)));
    expect(list.filter(e => e.slug === 'receipt-register')).toEqual([
      expect.objectContaining({ category: 'sales', title: 'Receipt Register', slug: 'receipt-register' }),
    ]);
    expect(editionCatalog('cloud').some(e => e.slug === 'receipt-register')).toBe(false);
  });

  it('simple and network see the same catalogue', () => {
    expect(editionCatalog('simple')).toEqual(editionCatalog('network'));
  });
});
