import { getDatabaseService } from './databaseService.js';
import { notifyDailyReportUpdated } from './dailyReportNotify.js';
import { DEFAULT_APPROVALS, normaliseApprovals, type Approvals } from '../shared/settingsAccess.js';
import { invalidateTenantTimezoneCache, isValidIanaTimezone, normalizeShopTimezone } from '../utils/shopTimezone.js';

/**
 * A section lock lives this long without a heartbeat (same TTL as the legacy shop-wide lock), so a
 * crashed browser or a dropped connection frees the section within 90 s. MYSHOP_SETTINGS_LOCK_TTL_MS
 * may only shorten it (5–90 s), for the lock-recovery rehearsal.
 */
export function sectionLockTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MYSHOP_SETTINGS_LOCK_TTL_MS);
  return Number.isFinite(n) && n >= 5_000 && n < 90_000 ? n : 90_000;
}

export interface ShopSettings {
  approvals: Approvals;
  currency: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface SectionLockHolder {
  userId: string;
  userName: string;
  acquiredAt: string;
  expiresAt: string;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

export interface ShopProfile {
  name: string;
  phone: string;
  address: string;
  taxId: string;
  logoUrl: string;
  currency: string;
  timezone: string;
}

/** Throws a 400-style error naming the field; returns trimmed values. */
export function validateProfile(input: unknown): ShopProfile {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (k: string, max: number) => {
    const v = src[k];
    if (v != null && typeof v !== 'string') throw fieldError(k, `${k} must be text`);
    const s = String(v ?? '').trim();
    if (s.length > max) throw fieldError(k, `${k} is too long (at most ${max} characters)`);
    return s;
  };
  const name = str('name', 120);
  if (!name) throw fieldError('name', 'Shop name is required');
  const currency = str('currency', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw fieldError('currency', 'Currency must be a three-letter code such as PKR');
  // normalizeShopTimezone falls back to the default for unknown zones, so check the raw value first.
  const rawTz = str('timezone', 64);
  if (rawTz && !isValidIanaTimezone(rawTz)) throw fieldError('timezone', 'Unknown timezone');
  const timezone = normalizeShopTimezone(rawTz);
  const logoUrl = str('logoUrl', 500);
  if (logoUrl.startsWith('blob:') || logoUrl.startsWith('data:')) throw fieldError('logoUrl', 'Upload the logo before saving');
  return { name, phone: str('phone', 40), address: str('address', 300), taxId: str('taxId', 60), logoUrl, currency, timezone };
}

function fieldError(field: string, message: string) {
  return Object.assign(new Error(message), { statusCode: 400, field });
}

/**
 * WP-10: `shop_settings` (approvals, currency) and one Settings edit lock per section
 * (`settings_section_locks`). Rows are created lazily; a missing row means the defaults.
 */
export class SettingsService {
  private db = getDatabaseService();

  async getShopSettings(tenantId: string): Promise<ShopSettings> {
    const rows = await this.db.query<any>(
      `SELECT approvals, currency, updated_at, updated_by FROM shop_settings WHERE tenant_id = $1`,
      [tenantId]
    );
    if (!rows.length) return { approvals: { ...DEFAULT_APPROVALS }, currency: 'PKR', updatedAt: null, updatedBy: null };
    const r = rows[0];
    const raw = typeof r.approvals === 'string' ? JSON.parse(r.approvals) : r.approvals;
    return {
      approvals: normaliseApprovals(raw),
      currency: r.currency || 'PKR',
      updatedAt: r.updated_at ? iso(r.updated_at) : null,
      updatedBy: r.updated_by ?? null,
    };
  }

  /** Upserts the given fields; the caller validates them. */
  async updateShopSettings(
    tenantId: string,
    userId: string | null,
    patch: { approvals?: Approvals; currency?: string }
  ): Promise<ShopSettings> {
    const current = await this.getShopSettings(tenantId);
    const approvals = JSON.stringify(patch.approvals ?? current.approvals);
    const currency = patch.currency ?? current.currency;
    const cast = this.db.getType() === 'postgres' ? '$2::jsonb' : '$2';
    await this.db.execute(
      `INSERT INTO shop_settings (tenant_id, approvals, currency, updated_at, updated_by)
       VALUES ($1, ${cast}, $3, CURRENT_TIMESTAMP, $4)
       ON CONFLICT (tenant_id) DO UPDATE
         SET approvals = EXCLUDED.approvals, currency = EXCLUDED.currency,
             updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [tenantId, approvals, currency, userId]
    );
    return this.getShopSettings(tenantId);
  }

  // --- Shop profile (one transaction) --------------------------------------------------------

  async getProfile(tenantId: string): Promise<ShopProfile> {
    const [t] = await this.db.query<any>(`SELECT name, company_name, phone, address, timezone FROM tenants WHERE id = $1`, [tenantId]);
    if (!t) throw Object.assign(new Error('Tenant not found'), { statusCode: 404 });
    const [r] = await this.db.query<any>(
      `SELECT shop_name, shop_phone, shop_address, tax_id, logo_url FROM pos_receipt_settings WHERE tenant_id = $1`,
      [tenantId]
    );
    const s = await this.getShopSettings(tenantId);
    // Receipts print the receipt header, so it wins where both are set.
    return {
      name: r?.shop_name || t.company_name || t.name || '',
      phone: r?.shop_phone || t.phone || '',
      address: r?.shop_address || t.address || '',
      taxId: r?.tax_id || '',
      logoUrl: r?.logo_url || '',
      currency: s.currency,
      timezone: normalizeShopTimezone(t.timezone),
    };
  }

  /**
   * Saves the whole profile or nothing: tenant row, receipt header and currency are written in one
   * database transaction. The logo file is uploaded beforehand (POST /shop/upload-image); only its URL
   * is saved here, so a failed save can be retried without uploading again.
   */
  async saveProfile(tenantId: string, userId: string | null, input: unknown): Promise<ShopProfile> {
    const p = validateProfile(input);
    const before = await this.getProfile(tenantId);
    const logoChanged = p.logoUrl !== before.logoUrl && !!p.logoUrl;
    const settingsCast = this.db.getType() === 'postgres' ? '$2::jsonb' : '$2';
    const approvals = JSON.stringify((await this.getShopSettings(tenantId)).approvals);
    await this.db.transaction(async (tx: any) => {
      await tx.execute(
        `UPDATE tenants SET company_name = $1, phone = $2, address = $3, timezone = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
        [p.name, p.phone || null, p.address || null, p.timezone, tenantId]
      );
      await tx.execute(`INSERT INTO pos_receipt_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId]);
      await tx.execute(
        `UPDATE pos_receipt_settings
            SET shop_name = $1, shop_phone = $2, shop_address = $3, tax_id = $4, logo_url = $5,
                show_logo = CASE WHEN $6 THEN TRUE ELSE show_logo END, updated_at = CURRENT_TIMESTAMP
          WHERE tenant_id = $7`,
        [p.name, p.phone, p.address, p.taxId, p.logoUrl, logoChanged, tenantId]
      );
      await tx.execute(
        `INSERT INTO shop_settings (tenant_id, approvals, currency, updated_at, updated_by)
         VALUES ($1, ${settingsCast}, $3, CURRENT_TIMESTAMP, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET currency = EXCLUDED.currency, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
        [tenantId, approvals, p.currency, userId]
      );
    });
    invalidateTenantTimezoneCache(tenantId);
    return this.getProfile(tenantId);
  }

  // --- Section locks -------------------------------------------------------------------------

  private async purgeExpired(tenantId: string) {
    await this.db.execute(`DELETE FROM settings_section_locks WHERE tenant_id = $1 AND expires_at < $2`, [
      tenantId,
      new Date(),
    ]);
  }

  private async holder(tenantId: string, section: string): Promise<SectionLockHolder | null> {
    const rows = await this.db.query<any>(
      `SELECT user_id, user_name, acquired_at, expires_at FROM settings_section_locks WHERE tenant_id = $1 AND section = $2`,
      [tenantId, section]
    );
    if (!rows.length) return null;
    const r = rows[0];
    return { userId: r.user_id, userName: r.user_name || 'Another user', acquiredAt: iso(r.acquired_at), expiresAt: iso(r.expires_at) };
  }

  async getSectionLock(tenantId: string, section: string) {
    await this.purgeExpired(tenantId);
    const h = await this.holder(tenantId, section);
    return h ? { locked: true as const, lockedBy: h } : { locked: false as const };
  }

  /** Takes or extends the lock. Returns the other holder when someone else has it. */
  async acquireSectionLock(tenantId: string, section: string, userId: string, userName: string | null) {
    await this.purgeExpired(tenantId);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + sectionLockTtlMs());
    const inserted = await this.db.query(
      `INSERT INTO settings_section_locks (tenant_id, section, user_id, user_name, acquired_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, section) DO NOTHING
       RETURNING section`,
      [tenantId, section, userId, userName, now, expiresAt]
    );
    if (inserted.length) {
      await notifyDailyReportUpdated(tenantId, 'settings_edit_lock_changed');
      return { acquired: true as const, acquiredAt: now.toISOString(), expiresAt: expiresAt.toISOString() };
    }
    const h = await this.holder(tenantId, section);
    if (h && h.userId !== userId) return { acquired: false as const, lockedBy: h };
    // Our own lock (another tab or a retry): extend it. A row that vanished between the two
    // statements is simply taken again on the next call.
    await this.db.execute(
      `UPDATE settings_section_locks SET expires_at = $1 WHERE tenant_id = $2 AND section = $3 AND user_id = $4`,
      [expiresAt, tenantId, section, userId]
    );
    return { acquired: true as const, acquiredAt: h?.acquiredAt ?? now.toISOString(), expiresAt: expiresAt.toISOString() };
  }

  async heartbeatSectionLock(tenantId: string, section: string, userId: string) {
    await this.purgeExpired(tenantId);
    const expiresAt = new Date(Date.now() + sectionLockTtlMs());
    const rows = await this.db.query(
      `UPDATE settings_section_locks SET expires_at = $1 WHERE tenant_id = $2 AND section = $3 AND user_id = $4 RETURNING section`,
      [expiresAt, tenantId, section, userId]
    );
    return rows.length ? { ok: true as const, expiresAt: expiresAt.toISOString() } : { ok: false as const };
  }

  async releaseSectionLock(tenantId: string, section: string, userId: string) {
    await this.db.execute(`DELETE FROM settings_section_locks WHERE tenant_id = $1 AND section = $2 AND user_id = $3`, [
      tenantId,
      section,
      userId,
    ]);
    await notifyDailyReportUpdated(tenantId, 'settings_edit_lock_changed');
  }
}

let instance: SettingsService | null = null;
export function getSettingsService(): SettingsService {
  if (!instance) instance = new SettingsService();
  return instance;
}
