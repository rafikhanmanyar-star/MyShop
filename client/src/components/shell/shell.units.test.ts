import { describe, expect, it } from 'vitest';
import { editionHasFeature, type Edition } from '../../shared/editionFeatures';
import { navFor } from './navConfig';
import { buildCommands, filterCommands, matchScore, pushRecent, readRecent } from './commands';
import { resolveCollapsed } from './useSidebarState';
import { connectionLabel } from './StatusBar';
import { normaliseMoney } from '../ui/MoneyInput';

const has = (e: Edition) => (f: Parameters<typeof editionHasFeature>[1]) => editionHasFeature(e, f);
const commandsFor = (e: Edition, role: string) => buildCommands(navFor(e, role, has(e)), role, has(e));

describe('palette commands', () => {
  it('filters actions by role', () => {
    const ids = (e: Edition, r: string) => commandsFor(e, r).filter((c) => c.group === 'Actions').map((c) => c.id);
    expect(ids('simple', 'admin')).toEqual(['act:new-sale', 'act:receive-khata', 'act:add-product', 'act:new-bill', 'act:add-expense']);
    expect(ids('simple', 'pos_cashier')).toEqual(['act:new-sale', 'act:receive-khata']);
    expect(ids('network', 'accountant')).toEqual(['act:receive-khata', 'act:new-bill', 'act:add-expense']);
  });

  it('"Go to" mirrors the visible nav (no cloud pages offline)', () => {
    const goTo = commandsFor('simple', 'admin').filter((c) => c.group === 'Go to').map((c) => c.path);
    expect(goTo).toContain('/expenses');
    expect(goTo).not.toContain('/order-center');
    expect(commandsFor('cloud', 'admin').some((c) => c.path === '/order-center')).toBe(true);
  });

  it('matches prefixes, words, substrings and subsequences', () => {
    expect(matchScore('exp', 'Expenses')).toBe(100);
    expect(matchScore('ret', 'Sales & Returns')).toBe(80);
    expect(matchScore('xpen', 'Expenses')).toBe(60);
    expect(matchScore('adex', 'Add expense')).toBe(20);
    expect(matchScore('zzz', 'Expenses')).toBe(0);
    expect(filterCommands(commandsFor('simple', 'admin'), 'khata')[0].label).toBe('Khata');
  });

  it('keeps the last five recent commands per user', () => {
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'b']) pushRecent('u1', id);
    expect(readRecent('u1')).toEqual(['b', 'f', 'e', 'd', 'c']);
    expect(readRecent('u2')).toEqual([]);
  });
});

describe('sidebar collapse rules', () => {
  it('collapses on POS unless expanded there', () => {
    expect(resolveCollapsed({ isPos: true, posExpanded: false, stored: false })).toBe(true);
    expect(resolveCollapsed({ isPos: true, posExpanded: true, stored: true })).toBe(false);
  });
  it('is expanded elsewhere unless the user collapsed it', () => {
    expect(resolveCollapsed({ isPos: false, posExpanded: false, stored: null })).toBe(false);
    expect(resolveCollapsed({ isPos: false, posExpanded: false, stored: true })).toBe(true);
  });
});

describe('status bar connection label', () => {
  it('per edition', () => {
    expect(connectionLabel('simple', 'ok', true)).toEqual({ ok: true, label: 'Local service running' });
    expect(connectionLabel('simple', 'down', true)).toEqual({ ok: false, label: 'Service stopped' });
    expect(connectionLabel('network', 'down', true).label).toMatch(/^Main PC unreachable|^Service stopped/);
    expect(connectionLabel('network', 'unknown', true).ok).toBeNull();
    expect(connectionLabel('cloud', 'unknown', true)).toEqual({ ok: true, label: 'Online · synced' });
    expect(connectionLabel('cloud', 'unknown', false, 3)).toEqual({ ok: false, label: 'Offline · 3 sales waiting to sync' });
  });
});

describe('normaliseMoney', () => {
  it('formats to 2 dp without float drift', () => {
    expect(normaliseMoney('12.5')).toBe('12.50');
    expect(normaliseMoney('1.005')).toBe('1.01');
    expect(normaliseMoney('0.1')).toBe('0.10');
    expect(normaliseMoney('')).toBe('');
    expect(normaliseMoney('abc')).toBe('');
    expect(normaliseMoney('-3.456')).toBe('-3.46');
  });
});

