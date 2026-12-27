/**
 * WP-10 integration test against a real PostgreSQL migrated to 090 (never production).
 * Run: TEST_DATABASE_URL=postgres://…/throwaway npx vitest run services/settingsService.integration.test.ts
 * Creates its own tenant and removes it afterwards (tenant FKs cascade).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const tenantId = `wp10-it-${Date.now()}`;

describe.skipIf(!url)('shop settings and per-section locks (real PostgreSQL)', () => {
  let db: any;
  let svc: any;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = (await import('./databaseService.js')).getDatabaseService();
    svc = (await import('./settingsService.js')).getSettingsService();
    await db.query(`INSERT INTO tenants (id, name, email) VALUES ($1, 'WP-10 IT', $2)`, [tenantId, `${tenantId}@example.invalid`]);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
  });

  it('a tenant without a row reads the defaults (all approvals off, PKR)', async () => {
    const s = await svc.getShopSettings(tenantId);
    expect(s.approvals).toEqual({ expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null });
    expect(s.currency).toBe('PKR');
    expect(s.updatedAt).toBeNull();
  });

  it('the column default matches the shared default', async () => {
    await db.query(`INSERT INTO shop_settings (tenant_id) VALUES ($1)`, [tenantId]);
    const s = await svc.getShopSettings(tenantId);
    expect(s.approvals).toEqual({ expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null });
  });

  it('upserts currency and keeps approvals', async () => {
    const s = await svc.updateShopSettings(tenantId, 'owner-1', { currency: 'USD' });
    expect(s.currency).toBe('USD');
    expect(s.updatedBy).toBe('owner-1');
    expect(s.approvals.expenses).toBe(false);
  });

  it('locks are per section: two owners edit different sections at once', async () => {
    const a = await svc.acquireSectionLock(tenantId, 'profile', 'owner-1', 'Karim');
    const b = await svc.acquireSectionLock(tenantId, 'pos', 'owner-2', 'Sana');
    expect(a.acquired).toBe(true);
    expect(b.acquired).toBe(true);
  });

  it('a second editor of the same section sees the holder and since when', async () => {
    const r = await svc.acquireSectionLock(tenantId, 'profile', 'owner-2', 'Sana');
    expect(r.acquired).toBe(false);
    expect(r.lockedBy.userName).toBe('Karim');
    expect(new Date(r.lockedBy.acquiredAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('the holder re-acquires (another tab) keeping acquiredAt, and heartbeats', async () => {
    const first = await svc.getSectionLock(tenantId, 'profile');
    const again = await svc.acquireSectionLock(tenantId, 'profile', 'owner-1', 'Karim');
    expect(again.acquired).toBe(true);
    expect(again.acquiredAt).toBe(first.lockedBy.acquiredAt);
    expect((await svc.heartbeatSectionLock(tenantId, 'profile', 'owner-1')).ok).toBe(true);
    expect((await svc.heartbeatSectionLock(tenantId, 'profile', 'owner-2')).ok).toBe(false);
  });

  it('release frees the section; others are untouched', async () => {
    await svc.releaseSectionLock(tenantId, 'profile', 'owner-1');
    expect((await svc.getSectionLock(tenantId, 'profile')).locked).toBe(false);
    expect((await svc.getSectionLock(tenantId, 'pos')).locked).toBe(true);
  });

  it('an expired lock (window closed without release) is taken over', async () => {
    await db.query(`UPDATE settings_section_locks SET expires_at = NOW() - INTERVAL '1 second' WHERE tenant_id = $1 AND section = 'pos'`, [
      tenantId,
    ]);
    const r = await svc.acquireSectionLock(tenantId, 'pos', 'owner-1', 'Karim');
    expect(r.acquired).toBe(true);
  });

  it('profile: saves tenant row, receipt header and currency together', async () => {
    const saved = await svc.saveProfile(tenantId, 'owner-1', {
      name: ' Karim General Store ',
      phone: '0300-1234567',
      address: 'Shop 12, Main Bazar',
      taxId: 'NTN-1',
      logoUrl: '',
      currency: 'pkr',
      timezone: 'Asia/Karachi',
    });
    expect(saved).toMatchObject({ name: 'Karim General Store', phone: '0300-1234567', currency: 'PKR', taxId: 'NTN-1' });
    const [t] = await db.query(`SELECT company_name, phone, address FROM tenants WHERE id = $1`, [tenantId]);
    const [r] = await db.query(`SELECT shop_name, shop_phone, tax_id FROM pos_receipt_settings WHERE tenant_id = $1`, [tenantId]);
    expect(t).toMatchObject({ company_name: 'Karim General Store', phone: '0300-1234567', address: 'Shop 12, Main Bazar' });
    expect(r).toMatchObject({ shop_name: 'Karim General Store', shop_phone: '0300-1234567', tax_id: 'NTN-1' });
  });

  it('profile: a failure part-way through leaves nothing saved, and a retry then succeeds', async () => {
    const before = await svc.getProfile(tenantId);
    // The receipt-header statement fails after the tenant row has already been updated in the transaction.
    await db.query(
      `CREATE OR REPLACE FUNCTION wp10_fail_receipt() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`
    );
    await db.query(
      `CREATE TRIGGER wp10_fail BEFORE UPDATE ON pos_receipt_settings FOR EACH ROW WHEN (NEW.tenant_id = '${tenantId}') EXECUTE FUNCTION wp10_fail_receipt()`
    );
    try {
      await expect(svc.saveProfile(tenantId, 'owner-1', { ...before, name: 'Half Saved', phone: '0000', currency: 'USD' })).rejects.toThrow(
        /simulated failure/
      );
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS wp10_fail ON pos_receipt_settings`);
      await db.query(`DROP FUNCTION IF EXISTS wp10_fail_receipt()`);
    }
    expect(await svc.getProfile(tenantId)).toEqual(before);
    const [t] = await db.query(`SELECT company_name, phone FROM tenants WHERE id = $1`, [tenantId]);
    expect(t.company_name).toBe(before.name);
    expect(t.phone).toBe(before.phone);
    const retried = await svc.saveProfile(tenantId, 'owner-1', { ...before, name: 'Half Saved', phone: '0000', currency: 'USD' });
    expect(retried).toMatchObject({ name: 'Half Saved', phone: '0000', currency: 'USD' });
  });

  it('profile: validation names the field and writes nothing', async () => {
    const before = await svc.getProfile(tenantId);
    const cases: [Record<string, string>, string][] = [
      [{ name: '  ' }, 'name'],
      [{ currency: 'RUPEE' }, 'currency'],
      [{ timezone: 'Mars/Base' }, 'timezone'],
      [{ logoUrl: 'blob:x' }, 'logoUrl'],
    ];
    for (const [patch, field] of cases) {
      await expect(svc.saveProfile(tenantId, 'o', { ...before, ...patch })).rejects.toMatchObject({ statusCode: 400, field });
    }
    expect(await svc.getProfile(tenantId)).toEqual(before);
  });

  it('legacy shop-wide lock: an older client cannot hold it for more than 30 minutes', async () => {
    const shop = (await import('./shopService.js')).getShopService();
    const add = async (suffix: string, name: string) =>
      (
        await db.query(`INSERT INTO users (id, tenant_id, username, name, role) VALUES ($1, $2, $1, $3, 'admin') RETURNING id`, [
          `${tenantId}-${suffix}`,
          tenantId,
          name,
        ])
      )[0].id as string;
    const oldClient = await add('u1', 'Old client');
    const owner = await add('u2', 'New owner');
    expect((await shop.acquireSettingsEditLock(tenantId, oldClient, 'Old client')).acquired).toBe(true);
    expect((await shop.acquireSettingsEditLock(tenantId, owner, 'New owner')).acquired).toBe(false);
    // Still heartbeating (not expired), but held for 31 minutes.
    await db.query(
      `UPDATE settings_edit_locks SET acquired_at = NOW() - INTERVAL '31 minutes', expires_at = NOW() + INTERVAL '60 seconds' WHERE tenant_id = $1`,
      [tenantId]
    );
    expect((await shop.acquireSettingsEditLock(tenantId, owner, 'New owner')).acquired).toBe(true);
    await shop.releaseSettingsEditLock(tenantId, owner);
  });
});
