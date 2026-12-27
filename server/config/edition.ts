/**
 * Product edition (runtime).
 *
 *  - cloud    (default) Render-hosted multi-tenant API: mobile app, rider app, voice orders,
 *             order center, platform admin — everything.
 *  - simple   Offline single-PC install (API + PostgreSQL on 127.0.0.1).
 *  - network  Offline shop network: the Main PC serves the API/UI to counter terminals on the LAN.
 *
 * Set with MYSHOP_EDITION=simple|network|cloud (Electron sets it from runtime.json; Render sets
 * cloud). The legacy value `standalone` maps to `simple`. MYSHOP_MODE optionally refines the
 * install mode (`network-main` / `network-terminal`); it must agree with the edition.
 *
 * Features are gated through `hasFeature()` on the shared table in `shared/editionFeatures.ts`.
 */
import {
  type Edition,
  type EditionFeature,
  type EditionMode,
  defaultModeForEdition,
  editionFromMode,
  editionHasFeature,
  parseEdition,
  parseEditionMode,
} from '../shared/editionFeatures.js';

export type { Edition, EditionFeature, EditionMode } from '../shared/editionFeatures.js';
/** @deprecated use `Edition`. */
export type MyShopEdition = Edition;

export function readEdition(env: NodeJS.ProcessEnv = process.env): Edition {
  return parseEdition(env.MYSHOP_EDITION) ?? 'cloud';
}

export function readMode(env: NodeJS.ProcessEnv = process.env): EditionMode {
  const edition = readEdition(env);
  const mode = parseEditionMode(env.MYSHOP_MODE);
  return mode && editionFromMode(mode) === edition ? mode : defaultModeForEdition(edition);
}

export const EDITION: Edition = readEdition();
export const MODE: EditionMode = readMode();

export function isOffline(): boolean {
  return EDITION !== 'cloud';
}
export function isNetwork(): boolean {
  return EDITION === 'network';
}
export function isCloud(): boolean {
  return EDITION === 'cloud';
}

/** Alias kept so existing gates keep working: true for every offline edition. */
export const IS_STANDALONE = isOffline();

export function hasFeature(feature: EditionFeature): boolean {
  return editionHasFeature(EDITION, feature);
}

/**
 * Network bind address.
 *  - cloud: 0.0.0.0 (Render)
 *  - offline: 127.0.0.1 unless MYSHOP_BIND_HOST is set (the LAN "Main PC" sets 0.0.0.0
 *    so terminals on the shop network can connect).
 */
export function resolveBindHost(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.MYSHOP_BIND_HOST || '').trim();
  if (explicit) return explicit;
  return readEdition(env) === 'cloud' ? '0.0.0.0' : '127.0.0.1';
}

/** Hosts that must never be used as the database in offline installs. */
export function isRemoteDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (url.startsWith('sqlite:')) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return /render\.com$|amazonaws\.com$|supabase\.co$|neon\.tech$/.test(host);
  } catch {
    return false;
  }
}
