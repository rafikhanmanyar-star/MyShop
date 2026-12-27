/**
 * Edition feature table — single source of truth for `hasFeature()` (implementation brief §2.3).
 *
 * THIS FILE IS DUPLICATED VERBATIM in `client/src/shared/editionFeatures.ts` and
 * `server/shared/editionFeatures.ts`. Edit both; `server/shared/editionFeatures.test.ts` fails
 * when the copies differ. Keep it dependency-free (no imports, no env access).
 */

/** Feature-gating edition. */
export type Edition = 'simple' | 'network' | 'cloud';

/** How this PC runs (`runtime.json.mode`). */
export type EditionMode = 'simple' | 'network-main' | 'network-terminal' | 'cloud';

export const EDITIONS: readonly Edition[] = ['simple', 'network', 'cloud'];
export const EDITION_MODES: readonly EditionMode[] = ['simple', 'network-main', 'network-terminal', 'cloud'];

const ALL = ['simple', 'network', 'cloud'] as const;
const OFFLINE_SIMPLE = ['simple'] as const;
const NETWORK_ONLY = ['network'] as const;
const MULTI_COUNTER = ['network', 'cloud'] as const;
const CLOUD_ONLY = ['cloud'] as const;
const OFFLINE_EDITIONS = ['simple', 'network'] as const;
/** Not enabled in any edition until the owner decides (kept in code, switched off). */
const NO_EDITION = [] as const;

/** Feature key → editions that have it. */
export const EDITION_FEATURES = {
  // Every edition
  dashboard: ALL,
  pos: ALL,
  salesReturns: ALL,
  khata: ALL,
  inventory: ALL,
  categories: ALL,
  purchases: ALL,
  purchaseOrders: ALL,
  suppliers: ALL,
  expenses: ALL,
  accounting: ALL,
  accountingAdvanced: ALL,
  reports: ALL,
  backupRestore: ALL,
  settings: ALL,
  updates: ALL,
  corrections: ALL,
  approvals: ALL,
  // Simple only
  daySummary: OFFLINE_SIMPLE,
  // Multi-counter editions (brief §2.3 lists these as Network-only, but §4.1 / §5.12 keep
  // per-counter shifts and terminals in Cloud; Cloud behaviour must not change)
  shifts: MULTI_COUNTER,
  terminals: MULTI_COUNTER,
  counterFilters: MULTI_COUNTER,
  // Shop Network only
  lanPairing: NETWORK_ONLY,
  // Cloud only
  dataExportOnly: CLOUD_ONLY,
  multiStore: CLOUD_ONLY,
  orderCenter: CLOUD_ONLY,
  mobileOrders: CLOUD_ONLY,
  voiceOrders: CLOUD_ONLY,
  riders: CLOUD_ONLY,
  offers: CLOUD_ONLY,
  recipes: CLOUD_ONLY,
  loyaltyAdmin: CLOUD_ONLY,
  customerFeedback: CLOUD_ONLY,
  biAnalytics: CLOUD_ONLY,
  forecast: CLOUD_ONLY,
  mobileBranding: CLOUD_ONLY,
  mobileOverview: CLOUD_ONLY,
  pwa: CLOUD_ONLY,
  publicRegister: CLOUD_ONLY,
  platformAdmin: CLOUD_ONLY,
  // Cloud's established browser offline queue: sales (offlineSaleQueue) and other shop changes (offlineWriteQueue),
  // with the pull-sync mirror that supports them. Simple and Network never keep shop changes in the browser: they write
  // to the local API or the Main PC, or say that nothing was recorded (owner decision 2026-09-28, Option A).
  offlineSaleQueue: CLOUD_ONLY,
  offlineWriteQueue: CLOUD_ONLY,
  // Owner review of queued sales the server could not take (UAT F17 work). Off everywhere pending a separate decision.
  heldSaleReview: NO_EDITION,
  // Simple and Network: list, check and recover changes an older version left in this browser (never replayed silently).
  legacyBrowserChanges: OFFLINE_EDITIONS,
  // Simple and Network: a money-creating save (expense, purchase bill, supplier payment, khata payment received, sales
  // return, journal entry) must carry an Idempotency-Key; one without (an old page, a direct call) is refused before
  // anything is recorded, so it can never be recorded twice. Cloud unchanged.
  requireSaveKey: OFFLINE_EDITIONS,
} as const satisfies Record<string, readonly Edition[]>;

export type EditionFeature = keyof typeof EDITION_FEATURES;

export function editionHasFeature(edition: Edition, feature: EditionFeature): boolean {
  return (EDITION_FEATURES[feature] as readonly Edition[]).includes(edition);
}

/** Report catalogue categories that only exist in Cloud. */
export const CLOUD_ONLY_REPORT_CATEGORIES: readonly string[] = ['multi_branch', 'restaurant', 'ai'];

/** Individual report titles that only exist in Cloud. */
export const CLOUD_ONLY_REPORT_TITLES: readonly string[] = ['Sales by Branch', 'Stock Transfer Report', 'Loyalty Reports'];

export function editionHasReport(edition: Edition, category: string, title?: string): boolean {
  if (edition === 'cloud') return true;
  if (CLOUD_ONLY_REPORT_CATEGORIES.includes(category)) return false;
  return !(title && CLOUD_ONLY_REPORT_TITLES.includes(title));
}

export function editionFromMode(mode: EditionMode): Edition {
  if (mode === 'simple') return 'simple';
  if (mode === 'network-main' || mode === 'network-terminal') return 'network';
  return 'cloud';
}

export function defaultModeForEdition(edition: Edition): EditionMode {
  if (edition === 'simple') return 'simple';
  if (edition === 'network') return 'network-main';
  return 'cloud';
}

/**
 * Parse an edition value. `standalone` is the legacy two-edition value and maps to `simple`.
 * Unknown / empty → `null` (caller decides the default).
 */
export function parseEdition(raw: string | null | undefined): Edition | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'standalone') return 'simple';
  return (EDITIONS as readonly string[]).includes(v) ? (v as Edition) : null;
}

export function parseEditionMode(raw: string | null | undefined): EditionMode | null {
  const v = String(raw ?? '').trim().toLowerCase();
  return (EDITION_MODES as readonly string[]).includes(v) ? (v as EditionMode) : null;
}
