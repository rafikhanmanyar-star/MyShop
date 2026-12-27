/**
 * Product edition (runtime) — implementation brief §2.2.
 *
 *  - cloud    full multi-tenant app (browser build is always cloud).
 *  - simple   offline single-PC shop.
 *  - network  offline shop network (Main PC + counter terminals).
 *
 * The browser / cloud build (`vite build`) is fixed to `cloud` at build time and never asks the
 * server. The desktop build (`vite build --mode standalone`, or VITE_MYSHOP_EDITION=standalone)
 * reads the edition from `GET /api/setup/status` once at boot — `main.tsx` awaits
 * `initEdition()` before importing the app, so module-level reads of `EDITION` / `IS_STANDALONE`
 * see the resolved value.
 *
 * Gate features with `hasFeature()` (table in `shared/editionFeatures.ts`) rather than checking
 * the edition directly.
 */
import { getApiBaseUrl } from './apiUrl';
import {
  type Edition,
  type EditionFeature,
  type EditionMode,
  defaultModeForEdition,
  editionFromMode,
  editionHasFeature,
  parseEdition,
  parseEditionMode,
} from '../shared/editionFeatures';

export type { Edition, EditionFeature, EditionMode } from '../shared/editionFeatures';
/** @deprecated use `Edition`. */
export type MyShopEdition = Edition;
/** @deprecated use `EditionFeature`. */
export type CloudOnlyFeature = EditionFeature;

/** True for the desktop (offline-capable) build; false for the browser cloud build. */
export const IS_DESKTOP_BUILD =
  import.meta.env.MODE === 'standalone' || import.meta.env.VITE_MYSHOP_EDITION === 'standalone';

/** Edition assumed by the desktop build until (or if) the server answers. */
const DESKTOP_FALLBACK: Edition = parseEdition(import.meta.env.VITE_MYSHOP_EDITION) ?? 'simple';

export let EDITION: Edition = IS_DESKTOP_BUILD ? DESKTOP_FALLBACK : 'cloud';
export let MODE: EditionMode = defaultModeForEdition(EDITION);
/** Alias kept so existing gates keep working: true for every offline edition. */
export let IS_STANDALONE = EDITION !== 'cloud';

export interface SetupStatus {
  provisioned: boolean;
  edition: Edition;
  mode: EditionMode;
  shopName: string | null;
  hybridOrders?: boolean;
}

let setupStatus: SetupStatus | null = null;

function apply(edition: Edition, mode: EditionMode | null): void {
  EDITION = edition;
  MODE = mode && editionFromMode(mode) === edition ? mode : defaultModeForEdition(edition);
  IS_STANDALONE = edition !== 'cloud';
}

/**
 * Resolve the edition from the server (desktop build only). Never throws: on failure the desktop
 * fallback edition is kept. Call once before rendering.
 */
export async function initEdition(timeoutMs = 8000): Promise<void> {
  if (!IS_DESKTOP_BUILD) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${getApiBaseUrl()}/setup/status`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const edition = parseEdition(body?.edition);
    if (!edition) throw new Error(`unknown edition ${String(body?.edition)}`);
    apply(edition, parseEditionMode(body?.mode));
    setupStatus = {
      provisioned: !!body.provisioned,
      hybridOrders: IS_STANDALONE && body.hybridOrders === true,
      edition: EDITION,
      mode: MODE,
      shopName: typeof body.shopName === 'string' ? body.shopName : null,
    };
  } catch (err) {
    console.warn(`[edition] setup status unavailable, using ${EDITION}:`, err);
  } finally {
    clearTimeout(timer);
  }
}

/** WP-04: the first-run wizard created the shop (no reload needed before signing in). */
export function markProvisioned(shopName: string): void {
  setupStatus = { provisioned: true, edition: EDITION, mode: MODE, shopName };
}

/** Last `/api/setup/status` answer (null in the cloud build or when the server was unreachable). */
export function getSetupStatus(): SetupStatus | null {
  return setupStatus;
}

export function isOffline(): boolean {
  return EDITION !== 'cloud';
}
export function isNetwork(): boolean {
  return EDITION === 'network';
}
export function isCloud(): boolean {
  return EDITION === 'cloud';
}

export function hasFeature(feature: EditionFeature): boolean {
  if (feature === 'orderCenter' && IS_STANDALONE && setupStatus?.hybridOrders) return true;
  return editionHasFeature(EDITION, feature);
}

/** Short label for badges ("Simple POS", "Shop Network"); null in cloud. */
export function editionLabel(): string | null {
  if (EDITION === 'simple') return 'Simple POS';
  if (EDITION === 'network') return MODE === 'network-terminal' ? 'Shop Network · Counter' : 'Shop Network';
  return null;
}
