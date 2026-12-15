import { describe, expect, it } from 'vitest';
import { parseCompany, saveCompany } from './platformCompanyService.js';
import { cloudCompanyChart } from './coaSeedService.js';

const request = {
  company_name: ' City Market ', slug: 'CITY-market', email: 'City@Example.invalid',
  timezone: 'Asia/Karachi', adminName: 'Shop Owner', username: 'owner_1',
  password: 'x'.repeat(18),
};

describe('platform company setup', () => {
  it('normalizes the profile without including credentials', () => {
    const { profile, password } = parseCompany(request, true);
    expect(profile).toMatchObject({company_name: 'City Market', slug: 'city-market', email: 'city@example.invalid'});
    expect(profile).not.toHaveProperty('password');
    expect(password).toBe(request.password);
  });

  it.each([
    { password: 'short' }, { password: '😃'.repeat(19) }, { password: ' ' + request.password },
    { username: 'user name' }, { slug: 'admin' }, { slug: 'abc--def' }, { slug: 'https://example.test' },
    { email: 'invalid' }, { timezone: 'Invalid/Zone' }, { role: 'platform_admin' }, { id: 'override' },
    { chart: [] }, { actor_id: 'override' }, { company_name: '  ' }, { adminName: null },
  ])('rejects malformed values and unexpected properties %#', patch => {
    expect(() => parseCompany({ ...request, ...patch }, true)).toThrow();
  });

  it('allows clearing optional profile fields without replacing login credentials', () => {
    expect(parseCompany({ phone: '' }, false).profile).toEqual({ phone: null });
    for (const patch of [{ username: 'other' }, { password: request.password }, { settings: {} }, {}]) {
      expect(() => parseCompany(patch, false)).toThrow();
    }
  });

  it('requires a verified actor before accessing the database', async () => {
    await expect(saveCompany(undefined, null, request)).rejects.toMatchObject({status: 403});
  });

  it('has a unique account code and a lower-level parent for every non-root account', () => {
    const chart = cloudCompanyChart();
    expect(new Set(chart.map(a => a.name.toLowerCase())).size).toBe(chart.length);
    expect(chart.find(a => a.code === '51001')?.name).toBe('Cost of Goods Sold');
    const accounts = new Map(chart.map(a => [a.code, a]));
    expect(accounts.size).toBe(chart.length);
    for (const a of accounts.values()) {
      if (a.level === 1) expect(a.parent_code).toBeNull();
      else expect(accounts.get(a.parent_code!)?.level).toBeLessThan(a.level);
    }
  });
});
