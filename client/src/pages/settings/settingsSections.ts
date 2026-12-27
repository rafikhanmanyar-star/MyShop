import type { Edition } from '../../shared/editionFeatures';
import {
  canEditSettingsSection,
  canImportData,
  canLockSettingsSection,
  sectionUnavailableUntil, settingsSection,
  visibleSettingsSections,
  type SettingsSectionId,
} from '../../shared/settingsAccess';

/**
 * Settings nav registry (WP-10 plan §2, prototype `SETTINGS`): groups and labels per edition.
 * Who sees what comes from shared/settingsAccess.ts, which the server uses too.
 */
export interface SettingsNavItem {
  id: SettingsSectionId;
  label: string;
  /** Set when the section is shown but its behaviour belongs to a WP that has not shipped. */
  unavailableUntil?: string;
}
export interface SettingsNavGroup {
  label: string;
  items: SettingsNavItem[];
}

type Layout = [group: string, items: [SettingsSectionId, string][]][];

const OFFLINE: Layout = [
  ['Shop', [['profile', 'Shop profile'], ['users', 'Users & access'], ['pos', 'POS & receipts'], ['printers', 'Printers & devices']]],
  [
    'System',
    [
      ['terminals', 'Terminals & network'],
      ['backup', 'Backup & restore'],
      ['accounting', 'Accounting'],
      ['data', 'Data import / export'],
      ['about', 'About & updates'],
    ],
  ],
];

const CLOUD: Layout = [
  [
    'Store',
    [
      ['profile', 'Store profile'],
      ['users', 'Users & access'],
      ['pos', 'POS & receipts'],
      ['printers', 'Printers & devices (this PC)'],
      ['terminals', 'Terminals'],
    ],
  ],
  ['Online', [['mobile', 'Mobile app & branding'], ['delivery', 'Delivery & riders'], ['voice', 'Voice orders']]],
  // Owner decision Q3: Cloud keeps import, so the prototype's "Data export" reads "Data import / export".
  // Owner decision Q4: "Subscription" is hidden.
  ['Organisation', [['accounting', 'Accounting'], ['data', 'Data import / export'], ['about', 'About']]],
];

/** Role-specific labels: an accountant can export but not import (owner decision Q1). */
function roleLabel(id: SettingsSectionId, text: string, role: string | undefined): string {
  return id === 'data' && !canImportData(role) ? 'Data export' : text;
}

export function settingsNav(edition: Edition, role: string | undefined): SettingsNavGroup[] {
  const visible = new Set(visibleSettingsSections(edition, role));
  return (edition === 'cloud' ? CLOUD : OFFLINE)
    .map(([label, items]) => ({
      label,
      items: items
        .filter(([id]) => visible.has(id))
        .map(([id, text]) => ({ id, label: roleLabel(id, text, role), unavailableUntil: sectionUnavailableUntil(id, edition) })),
    }))
    .filter((g) => g.items.length > 0);
}

export function settingsSectionLabel(edition: Edition, id: string, role?: string): string {
  for (const [, items] of edition === 'cloud' ? CLOUD : OFFLINE) {
    const hit = items.find(([k]) => k === id);
    if (hit) return roleLabel(hit[0], hit[1], role);
  }
  return 'Settings';
}

/** Which section to show for a requested URL segment; `redirected` when it had to change. */
export function resolveSettingsSection(
  requested: string | undefined,
  edition: Edition,
  role: string | undefined
): { section: SettingsSectionId; redirected: boolean } {
  const visible = visibleSettingsSections(edition, role);
  const first = visible[0] ?? 'about';
  if (requested && (visible as string[]).includes(requested)) return { section: requested as SettingsSectionId, redirected: false };
  return { section: first, redirected: !!requested };
}

export const settingsPath = (id: SettingsSectionId) => `/settings/${id}`;

export { canEditSettingsSection, canLockSettingsSection };
