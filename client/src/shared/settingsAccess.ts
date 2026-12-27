/**
 * Settings sections × edition × role, and the approval switches (WP-10 plan §2, §9).
 *
 * THIS FILE IS DUPLICATED VERBATIM in `client/src/shared/settingsAccess.ts` and
 * `server/shared/settingsAccess.ts`. Edit both; `server/shared/settingsAccess.test.ts` fails
 * when the copies differ. Keep it dependency-free (no imports, no env access).
 */

type Edition = 'simple' | 'network' | 'cloud';
export type SettingsRole = 'admin' | 'accountant' | 'pos_cashier';

export type SettingsSectionId =
  | 'profile'
  | 'users'
  | 'pos'
  | 'printers'
  | 'terminals'
  | 'backup'
  | 'accounting'
  | 'data'
  | 'mobile'
  | 'delivery'
  | 'voice'
  | 'about';

export interface SettingsSectionAccess {
  id: SettingsSectionId;
  editions: readonly Edition[];
  /** Roles that see the section in the nav. */
  view: readonly SettingsRole[];
  /** Roles that can change it. Only these may take the section's edit lock. */
  edit: readonly SettingsRole[];
  /** Saved through the sticky Save/Discard footer (and therefore locked while edited). */
  form: boolean;
  /** Set while the section's behaviour belongs to a WP that has not shipped: shown, not usable. */
  unavailableUntil?: string;
  /** Editions where `unavailableUntil` applies (all editions when absent). */
  unavailableIn?: readonly Edition[];
}

const ALL = ['simple', 'network', 'cloud'] as const;
const OWNER = ['admin'] as const;

/** Order = nav order before grouping. Cloud "Subscription" is hidden (owner decision Q4). */
export const SETTINGS_SECTIONS: readonly SettingsSectionAccess[] = [
  { id: 'profile', editions: ALL, view: OWNER, edit: OWNER, form: true },
  { id: 'users', editions: ALL, view: OWNER, edit: OWNER, form: true },
  { id: 'pos', editions: ALL, view: OWNER, edit: OWNER, form: true },
  { id: 'printers', editions: ALL, view: ['admin', 'pos_cashier'], edit: OWNER, form: true },
  // WP-05 shipped pairing for Shop Network; Cloud terminals stay on the Multi-Store page.
  { id: 'terminals', editions: ['network', 'cloud'], view: OWNER, edit: OWNER, form: false, unavailableUntil: 'WP-05', unavailableIn: ['cloud'] },
  { id: 'backup', editions: ['simple', 'network'], view: ['admin', 'accountant'], edit: ['admin', 'accountant'], form: false },
  { id: 'accounting', editions: ALL, view: ['admin', 'accountant'], edit: ['admin', 'accountant'], form: true },
  // Owner decision Q1: accountants may export; import stays owner-only (UI and API). See canImportData.
  { id: 'data', editions: ALL, view: ['admin', 'accountant'], edit: OWNER, form: false },
  { id: 'mobile', editions: ['cloud'], view: OWNER, edit: OWNER, form: true },
  { id: 'delivery', editions: ['cloud'], view: OWNER, edit: OWNER, form: true },
  { id: 'voice', editions: ['cloud'], view: OWNER, edit: OWNER, form: true },
  { id: 'about', editions: ALL, view: ['admin', 'accountant', 'pos_cashier'], edit: [], form: false },
];

export function settingsSection(id: string): SettingsSectionAccess | undefined {
  return SETTINGS_SECTIONS.find((s) => s.id === id);
}

/** The WP a section is waiting for in this edition, or undefined when it is usable. */
export function sectionUnavailableUntil(id: string, edition: Edition): string | undefined {
  const s = settingsSection(id);
  if (!s?.unavailableUntil) return undefined;
  return !s.unavailableIn || s.unavailableIn.includes(edition) ? s.unavailableUntil : undefined;
}

function isRole(role: string | undefined | null): role is SettingsRole {
  return role === 'admin' || role === 'accountant' || role === 'pos_cashier';
}

export function canViewSettingsSection(id: string, edition: Edition, role: string | undefined | null): boolean {
  const s = settingsSection(id);
  return !!s && isRole(role) && s.editions.includes(edition) && s.view.includes(role);
}

export function canEditSettingsSection(id: string, edition: Edition, role: string | undefined | null): boolean {
  const s = settingsSection(id);
  return !!s && !sectionUnavailableUntil(id, edition) && isRole(role) && s.editions.includes(edition) && s.edit.includes(role);
}

/** A section edit lock may be taken only by a role that can edit a form section. Readers never lock. */
export function canLockSettingsSection(id: string, edition: Edition, role: string | undefined | null): boolean {
  return !!settingsSection(id)?.form && canEditSettingsSection(id, edition, role);
}

/** Excel / file import into the shop's data (owner decision Q1: owner only). Export is open to every role that sees Data. */
export function canImportData(role: string | undefined | null): boolean {
  return role === 'admin';
}

export function visibleSettingsSections(edition: Edition, role: string | undefined | null): SettingsSectionId[] {
  return SETTINGS_SECTIONS.filter((s) => canViewSettingsSection(s.id, edition, role)).map((s) => s.id);
}

// ---------------------------------------------------------------------------------------------
// Approval switches (brief §6.1). Owner decision Q2: shown, but a switch can be turned on only
// once the WP that enforces it has shipped; until then `enforced` is false and the API refuses.
// ---------------------------------------------------------------------------------------------

export interface Approvals {
  expenses: boolean;
  corrections: boolean;
  priceOverride: boolean;
  /** Discount percentage above which an owner PIN is needed; null = no limit (off). */
  discountsAbovePct: number | null;
}

export type ApprovalKey = keyof Approvals;

/**
 * Owner decision WP-08-Q4 (corrected 2026-09-29): every approval switch is OFF by default, for new and existing shops;
 * no discount limit is set until the owner sets one. Nothing about checkout changes until the owner switches it on.
 */
export const DEFAULT_APPROVALS: Approvals = {
  expenses: false,
  corrections: false,
  priceOverride: false,
  discountsAbovePct: null,
};

export const APPROVAL_ENFORCEMENT: Record<ApprovalKey, { enforcedBy: string; enforced: boolean }> = {
  expenses: { enforcedBy: 'WP-16', enforced: false },
  corrections: { enforcedBy: 'WP-17', enforced: true },
  priceOverride: { enforcedBy: 'WP-08', enforced: true },
  discountsAbovePct: { enforcedBy: 'WP-08', enforced: true },
};

export const APPROVAL_KEYS: readonly ApprovalKey[] = ['expenses', 'corrections', 'priceOverride', 'discountsAbovePct'];

function isOn(key: ApprovalKey, value: unknown): boolean {
  return key === 'discountsAbovePct' ? value != null : value === true;
}

/** Fills missing keys with the defaults and drops unknown ones (a stored false / null is the owner's choice). */
export function normaliseApprovals(raw: unknown): Approvals {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const has = (k: ApprovalKey) => Object.prototype.hasOwnProperty.call(src, k);
  const pct = src.discountsAbovePct;
  return {
    expenses: has('expenses') ? src.expenses === true : DEFAULT_APPROVALS.expenses,
    corrections: has('corrections') ? src.corrections === true : DEFAULT_APPROVALS.corrections,
    priceOverride: has('priceOverride') ? src.priceOverride === true : DEFAULT_APPROVALS.priceOverride,
    discountsAbovePct: has('discountsAbovePct') ? (typeof pct === 'number' && Number.isFinite(pct) ? pct : null) : DEFAULT_APPROVALS.discountsAbovePct,
  };
}

export type ApprovalsCheck =
  | { ok: true; value: Approvals }
  | { ok: false; error: string; key?: ApprovalKey; enforcedBy?: string };

/**
 * Validates an approvals update. Rejects wrong types, a percentage outside 1–100, and turning on a
 * switch whose enforcement has not shipped (`enforcement` defaults to APPROVAL_ENFORCEMENT).
 */
export function checkApprovalsUpdate(
  input: unknown,
  enforcement: Record<ApprovalKey, { enforcedBy: string; enforced: boolean }> = APPROVAL_ENFORCEMENT
): ApprovalsCheck {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'approvals must be an object' };
  const src = input as Record<string, unknown>;
  for (const k of Object.keys(src)) {
    if (!(APPROVAL_KEYS as readonly string[]).includes(k)) return { ok: false, error: `Unknown approval "${k}"` };
  }
  for (const k of ['expenses', 'corrections', 'priceOverride'] as const) {
    if (k in src && typeof src[k] !== 'boolean') return { ok: false, error: `${k} must be true or false`, key: k };
  }
  if ('discountsAbovePct' in src && src.discountsAbovePct !== null) {
    const p = src.discountsAbovePct;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 1 || p > 100) {
      return { ok: false, error: 'discountsAbovePct must be null or a number from 1 to 100', key: 'discountsAbovePct' };
    }
  }
  const value = normaliseApprovals(src);
  for (const k of APPROVAL_KEYS) {
    if (isOn(k, value[k]) && !enforcement[k].enforced) {
      return {
        ok: false,
        key: k,
        enforcedBy: enforcement[k].enforcedBy,
        error: "This approval can't be turned on yet: this version of MyShop does not enforce it.",
      };
    }
  }
  return { ok: true, value };
}
