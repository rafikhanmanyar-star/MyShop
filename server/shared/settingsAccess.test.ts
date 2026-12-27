import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_ENFORCEMENT,
  canEditSettingsSection,
  canImportData,
  canLockSettingsSection,
  checkApprovalsUpdate,
  normaliseApprovals,
  visibleSettingsSections,
} from './settingsAccess.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('settingsAccess', () => {
  it('client and server copies are identical', () => {
    const read = (p: string) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    expect(read(path.resolve(here, '../../client/src/shared/settingsAccess.ts'))).toBe(read(path.join(here, 'settingsAccess.ts')));
  });

  it('owner sections per edition (plan §2; Subscription hidden, Terminals shown)', () => {
    expect(visibleSettingsSections('simple', 'admin')).toEqual(['profile', 'users', 'pos', 'printers', 'backup', 'accounting', 'data', 'about']);
    expect(visibleSettingsSections('network', 'admin')).toEqual([
      'profile', 'users', 'pos', 'printers', 'terminals', 'backup', 'accounting', 'data', 'about',
    ]);
    expect(visibleSettingsSections('cloud', 'admin')).toEqual([
      'profile', 'users', 'pos', 'printers', 'terminals', 'accounting', 'data', 'mobile', 'delivery', 'voice', 'about',
    ]);
  });

  it('accountant: backup (offline), accounting, data export and about (decision Q1)', () => {
    expect(visibleSettingsSections('simple', 'accountant')).toEqual(['backup', 'accounting', 'data', 'about']);
    expect(visibleSettingsSections('network', 'accountant')).toEqual(['backup', 'accounting', 'data', 'about']);
    expect(visibleSettingsSections('cloud', 'accountant')).toEqual(['accounting', 'data', 'about']);
  });

  it('export for owner and accountant, import owner-only (decision Q1)', () => {
    expect(canImportData('admin')).toBe(true);
    expect(canImportData('accountant')).toBe(false);
    expect(canImportData('pos_cashier')).toBe(false);
    for (const e of ['simple', 'network', 'cloud'] as const) expect(canEditSettingsSection('data', e, 'accountant')).toBe(false);
  });

  it('cashier: printers (read-only) and about', () => {
    for (const e of ['simple', 'network', 'cloud'] as const) {
      expect(visibleSettingsSections(e, 'pos_cashier')).toEqual(['printers', 'about']);
      expect(canEditSettingsSection('printers', e, 'pos_cashier')).toBe(false);
    }
  });

  it('readers and unknown roles never take a lock; unavailable sections are not editable', () => {
    expect(canLockSettingsSection('printers', 'simple', 'pos_cashier')).toBe(false);
    expect(canLockSettingsSection('about', 'simple', 'admin')).toBe(false);
    expect(canLockSettingsSection('users', 'simple', 'accountant')).toBe(false);
    expect(canLockSettingsSection('users', 'simple', 'rider')).toBe(false);
    expect(canLockSettingsSection('accounting', 'network', 'accountant')).toBe(true);
    expect(canLockSettingsSection('printers', 'simple', 'admin')).toBe(true);
    expect(canEditSettingsSection('terminals', 'network', 'admin')).toBe(true);
    expect(canEditSettingsSection('terminals', 'cloud', 'admin')).toBe(false);
    expect(canLockSettingsSection('mobile', 'simple', 'admin')).toBe(false);
  });
});

describe('approvals (decision Q2: default off, not enableable until enforced)', () => {
  it('defaults are all off', () => {
    expect(normaliseApprovals(undefined)).toEqual({ expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null });
    // WP-17 enforces corrections; the others stay off until their WPs ship.
    expect(Object.entries(APPROVAL_ENFORCEMENT).filter(([, e]) => e.enforced).map(([k]) => k)).toEqual(['corrections', 'priceOverride', 'discountsAbovePct']);
  });

  it('accepts saving everything off', () => {
    expect(checkApprovalsUpdate({ expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null })).toEqual({
      ok: true,
      value: { expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null },
    });
  });

  it.each([
    [{ expenses: true }, 'expenses', 'WP-16'],
  ])('refuses %j until %s is enforced by %s', (input, key, wp) => {
    expect(checkApprovalsUpdate(input)).toMatchObject({ ok: false, key, enforcedBy: wp });
  });

  it('WP-08: price override and discounts above a limit can be switched on now that the POS enforces them', () => {
    expect(checkApprovalsUpdate({ priceOverride: true, discountsAbovePct: 10 })).toMatchObject({ ok: true, value: { priceOverride: true, discountsAbovePct: 10 } });
  });

  it('WP-17: corrections can be switched on now that it is enforced', () => {
    expect(checkApprovalsUpdate({ corrections: true })).toMatchObject({ ok: true, value: { corrections: true } });
  });

  it('allows a switch once its enforcement ships', () => {
    const enforced = { ...APPROVAL_ENFORCEMENT, expenses: { enforcedBy: 'WP-16', enforced: true } };
    expect(checkApprovalsUpdate({ expenses: true }, enforced)).toMatchObject({ ok: true, value: { expenses: true } });
  });

  it('rejects bad input', () => {
    expect(checkApprovalsUpdate(null).ok).toBe(false);
    expect(checkApprovalsUpdate({ expenses: 'yes' }).ok).toBe(false);
    expect(checkApprovalsUpdate({ discountsAbovePct: 0 }).ok).toBe(false);
    expect(checkApprovalsUpdate({ discountsAbovePct: 101 }).ok).toBe(false);
    expect(checkApprovalsUpdate({ other: false }).ok).toBe(false);
  });
});
