import bcrypt from 'bcryptjs';
import { cloudCompanyChart } from './coaSeedService.js';
import { getDatabaseService } from './databaseService.js';
import { provisionStandardPostingDefaults } from './standardPosting.js';
import { runWithTenantContext } from './tenantContext.js';
import type { TenantRow } from './tenantManagementService.js';
import { invalidateTenantTimezoneCache, isValidIanaTimezone } from '../utils/shopTimezone.js';

export class CompanyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const limits: Record<string, number> = {
  company_name: 120, slug: 48, email: 254, timezone: 64, phone: 40, address: 300,
};
const reserved = new Set(['api', 'admin', 'platform-admin', 'uploads', 'www']);

export function parseCompany(raw: unknown, create: boolean) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CompanyError('Enter company details.');
  const input = raw as Record<string, unknown>;
  const allowed: Record<string, number> = create
    ? { ...limits, adminName: 100, username: 48, password: 72 }
    : { ...limits, logo_url: 500, brand_color: 7 };
  const profile: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(allowed, key)) throw new CompanyError('Unexpected company field.');
    const optional = ['phone', 'address', 'logo_url', 'brand_color'].includes(key);
    if (optional && (value == null || value === '')) {
      profile[key] = null;
      continue;
    }
    if (typeof value !== 'string' || !value.trim() || value.length > allowed[key] || /[\x00-\x1f\x7f]/.test(value)) {
      throw new CompanyError('Invalid or oversized field. Check the company and administrator details.');
    }
    if (key !== 'password') profile[key] = value.trim();
  }
  const password = input.password;
  if (create) {
    if (!profile.company_name || !profile.email || !profile.slug || !profile.timezone || !profile.adminName) {
      throw new CompanyError('Complete all required fields.');
    }
    if (!/^[a-z0-9][a-z0-9._-]{2,47}$/i.test(profile.username || '')) {
      throw new CompanyError('Use 3–48 letters, digits, dots, underscores or hyphens for the username.');
    }
    if (typeof password !== 'string' || password !== password.trim() ||
        Array.from(password).length < 16 || Buffer.byteLength(password, 'utf8') > 72) {
      throw new CompanyError('Use at least 16 characters, at most 72 UTF-8 bytes and no outside spaces.');
    }
  } else if (!Object.keys(profile).length) throw new CompanyError('No changes supplied.');
  if (profile.slug) {
    profile.slug = profile.slug.toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(profile.slug) ||
        profile.slug.includes('--') || reserved.has(profile.slug)) {
      throw new CompanyError('Choose a unique shop code with 3–48 letters, digits or single internal hyphens.');
    }
  }
  if (profile.email) {
    profile.email = profile.email.toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(profile.email)) throw new CompanyError('Enter a valid email.');
  }
  if (profile.timezone && !isValidIanaTimezone(profile.timezone)) throw new CompanyError('Choose a valid time zone.');
  if (profile.brand_color && !/^#[\da-f]{6}$/i.test(profile.brand_color)) throw new CompanyError('Use a six-digit hex color.');
  if (profile.logo_url && !/^https:\/\/[^\s]+$/i.test(profile.logo_url)) throw new CompanyError('Use an HTTPS logo URL.');
  return { profile, password: create ? password as string : undefined };
}

/**
 * UAT26 CL-N4: a new Cloud company gets the same standard posting defaults as a new Simple or Network shop
 * (the 12 standard operating expense accounts approved for entry, and one cash payment account), inside the
 * company's own tenant scope. Idempotent.
 */
export async function provisionCloudCompany(tenantId: string) {
  const db = getDatabaseService();
  try {
    return await runWithTenantContext({ tenantId }, () => db.transaction((tx: any) => provisionStandardPostingDefaults(tx, tenantId)));
  } catch (err) {
    console.error('Cloud company standard posting defaults failed:', tenantId, (err as Error)?.message);
    throw new CompanyError('The company was created, but its standard expense and cash accounts were not set up. The owner can add a cash account and approve expense accounts in Settings › Accounting.', 500);
  }
}

export async function saveCompany(actor: {id: string; username: string} | undefined, id: string | null, raw: unknown) {
  if (!actor?.id || !actor.username) throw new CompanyError('Sign in as a platform administrator.', 403);
  const db = getDatabaseService();
  if (db.getType() !== 'postgres') throw new CompanyError('Cloud setup is unavailable.', 404);
  const { profile, password } = parseCompany(raw, id === null);
  const hash = password ? await bcrypt.hash(password, 12) : null;
  try {
    const [row] = await db.query<{ company: TenantRow }>(
      'SELECT public.platform_save_company($1,$2,$3,$4::jsonb,$5,$6::jsonb) AS company',
      [actor.id, actor.username, id, JSON.stringify(profile), hash,
        id === null ? JSON.stringify(cloudCompanyChart()) : null]
    );
    if (!row?.company?.id) throw new Error('Missing company');
    invalidateTenantTimezoneCache(row.company.id);
    if (id === null) await provisionCloudCompany(row.company.id);
    return row.company;
  } catch (err) {
    if (err instanceof CompanyError) throw err;
    const { code, constraint } = err as {code?: string; constraint?: string};
    if (code === '23505') {
      if (constraint === 'company_name') throw new CompanyError('That company name is already in use.', 409);
      if (constraint?.includes('email')) throw new CompanyError('That email is already in use.', 409);
      if (constraint?.includes('slug')) throw new CompanyError('That shop code is already in use.', 409);
      throw new CompanyError('Company details conflict with an existing record.', 409);
    }
    if (code === 'P0901') throw new CompanyError('Platform account unavailable.', 403);
    if (code === 'P0902') throw new CompanyError('Company not found.', 404);
    if (code === '22023') throw new CompanyError('Check the time zone and shop code. Existing codes are permanent.');
    if (code === '42883' || code === '42501') throw new CompanyError('Company setup is unavailable. Check migration 090 and its permissions.', 503);
    throw new CompanyError('Could not confirm the save. Refresh the list before retrying.', 500);
  }
}
