import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EDITION_FEATURES, editionFromMode, editionHasFeature, editionHasReport, parseEdition } from './editionFeatures.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('editionFeatures', () => {
  it('client and server copies are identical', () => {
    const read = (p: string) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    const server = read(path.join(here, 'editionFeatures.ts'));
    const client = read(path.resolve(here, '../../client/src/shared/editionFeatures.ts'));
    expect(client).toBe(server);
  });

  it('cloud has every feature except the offline-only ones and the switched-off held-sale review', () => {
    const offlineOnly = ['daySummary', 'lanPairing', 'legacyBrowserChanges', 'heldSaleReview', 'requireSaveKey'];
    for (const key of Object.keys(EDITION_FEATURES) as (keyof typeof EDITION_FEATURES)[]) {
      expect(editionHasFeature('cloud', key), key).toBe(!offlineOnly.includes(key));
    }
  });

  it('simple is network minus multi-counter features, plus day summary', () => {
    expect(editionHasFeature('simple', 'daySummary')).toBe(true);
    expect(editionHasFeature('network', 'daySummary')).toBe(false);
    for (const f of ['shifts', 'terminals', 'lanPairing', 'counterFilters'] as const) {
      expect(editionHasFeature('simple', f), f).toBe(false);
      expect(editionHasFeature('network', f), f).toBe(true);
    }
    for (const f of ['orderCenter', 'mobileOrders', 'riders', 'recipes', 'platformAdmin', 'offlineSaleQueue'] as const) {
      expect(editionHasFeature('simple', f), f).toBe(false);
      expect(editionHasFeature('network', f), f).toBe(false);
    }
  });

  it('Option A (2026-09-28): only Cloud keeps shop changes in the browser; held-sale review is on nowhere', () => {
    for (const e of ['simple', 'network'] as const) {
      expect(editionHasFeature(e, 'offlineSaleQueue')).toBe(false);
      expect(editionHasFeature(e, 'offlineWriteQueue')).toBe(false);
      expect(editionHasFeature(e, 'legacyBrowserChanges')).toBe(true);
      expect(editionHasFeature(e, 'publicRegister')).toBe(false);
    }
    expect(editionHasFeature('cloud', 'offlineSaleQueue')).toBe(true);
    expect(editionHasFeature('cloud', 'offlineWriteQueue')).toBe(true);
    expect(editionHasFeature('cloud', 'legacyBrowserChanges')).toBe(false);
    for (const e of ['simple', 'network', 'cloud'] as const) expect(editionHasFeature(e, 'heldSaleReview')).toBe(false);
  });

  it('gates cloud-only reports offline', () => {
    expect(editionHasReport('simple', 'ai')).toBe(false);
    expect(editionHasReport('network', 'financial', 'Sales by Branch')).toBe(false);
    expect(editionHasReport('network', 'sales', 'Daily Sales')).toBe(true);
    expect(editionHasReport('cloud', 'ai', 'Sales by Branch')).toBe(true);
  });

  it('maps modes and parses legacy values', () => {
    expect(editionFromMode('network-terminal')).toBe('network');
    expect(editionFromMode('simple')).toBe('simple');
    expect(parseEdition('standalone')).toBe('simple');
    expect(parseEdition('nope')).toBeNull();
  });
});
