/**
 * Full Shop Restore REPLACES the shop it runs in (owner decision after the first packaged UAT): a destination that already holds products, stock,
 * customers, sales and files is shown as "current data that will be replaced", the owner confirms it, a safety backup comes first, and the shop
 * becomes the backup EXACTLY (nothing merged, nothing of the old business left), while the local accounts and terminals stay.
 *
 * The "used" destination is a real one: a shop history (a second realistic shop) restored into a fresh Standalone shop, then local work on top
 * (a local cashier, a second terminal, a product, a bank account, an open shift, a mobile order, stray pictures).
 */
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropShop, services, type Shop } from '../../../corrections/test/kit.js';
import { exportShopBackup } from '../exporter.js';
import { LocalFilesSource } from '../files.js';
import { PURGE_BEFORE_REPLACE } from '../restoreDestination.js';
import { activateRestore, recoverRestores, SimulatedCrash } from '../restoreActivate.js';
import { discardStaging, previewRestore, RestoreBlocked, stageRestore, type RestoreEnv } from '../restoreStage.js';
import { restorableTables, tableGraph } from '../ownership.js';
import { dropDb } from './cloudShape.js';
import { cloneSeeded } from './seededTemplate.js';
import { buildShop, putFiles, type ShopInfo } from './shopFixture.js';

const base = process.env.TEST_DATABASE_URL;
const PASS = 'a long test passphrase for the replace restore';
const KDF = { m: 65536, t: 2 };
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe.skipIf(!base)('Full Shop Restore replaces the current shop (real PostgreSQL)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fbrep-'));
  const shops: Shop[] = [];
  const dests: string[] = [];
  let S: Awaited<ReturnType<typeof services>>;
  let A: Shop;
  let B: Shop;
  let infoA: ShopInfo;
  let backupA = '';
  let backupB = '';
  const srcUploads = path.join(dir, 'src-uploads');
  const decisions = { acknowledgeUserCollisions: true, acknowledgeReplace: true };

  const withClient = async <T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  };
  const rows = (url: string, sql: string, p?: any[]) => withClient(url, async (c) => (await c.query(sql, p)).rows);
  const counts = (url: string) => withClient(url, async (c) => {
    const out: Record<string, number> = {};
    for (const t of (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows) {
      out[t.table_name] = Number((await c.query(`SELECT COUNT(*)::int AS n FROM "${t.table_name}"`)).rows[0].n);
    }
    return out;
  });
  const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
  const uploadsSnapshot = (root: string) => Object.fromEntries(['product', 'category', 'expense'].flatMap((f) => walk(path.join(root, f))).map((p) => [path.relative(root, p).replace(/\\/g, '/'), sha(fs.readFileSync(p))]));
  const zoneOf = async (url: string) => (await rows(url, `SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`))[0].value as string;

  interface Dest { name: string; url: string; env: RestoreEnv; uploads: string; dataRoot: string; safety: { calls: number; atCall?: Record<string, number> }; tenant: string; ownerId: string; ownerHash: string }

  async function newDest(tag: string): Promise<Dest> {
    const name = `fb_rp_${process.pid}_${tag}`;
    const url = await cloneSeeded(base!, name);
    dests.push(name);
    const uploads = path.join(dir, `uploads-${tag}`);
    const dataRoot = path.join(dir, `data-${tag}`);
    fs.mkdirSync(uploads, { recursive: true });
    const safety: Dest['safety'] = { calls: 0 };
    const env: RestoreEnv = {
      connectionString: url, dataRoot, uploadsRoot: uploads, actor: { id: 'tester', name: 'Tester' },
      preRestoreBackup: async () => {
        safety.calls += 1;
        // the safety backup is taken while the shop is still exactly as it was
        safety.atCall = { shop_products: Number((await rows(url, `SELECT COUNT(*)::int AS n FROM shop_products`))[0].n), shop_sales: Number((await rows(url, `SELECT COUNT(*)::int AS n FROM shop_sales`))[0].n) };
        return { filename: `safety-${tag}-${safety.calls}.dump` };
      },
    };
    const t = (await rows(url, `SELECT id FROM tenants`))[0].id as string;
    const o = (await rows(url, `SELECT id, password FROM users`))[0];
    return { name, url, env, uploads, dataRoot, safety, tenant: t, ownerId: o.id, ownerHash: o.password };
  }

  /** A shop that has been used: shop B's history restored into it, then local work on top. */
  async function usedDest(tag: string): Promise<Dest> {
    const d = await newDest(tag);
    const st = await stageRestore(d.env, backupB, PASS, { acknowledgeUserCollisions: true });
    await activateRestore(d.env, st);
    d.safety.calls = 0;
    const t = d.tenant;
    const hash = await bcrypt.hash('local-pass-123', 4);
    await rows(d.url, `INSERT INTO users (id, tenant_id, username, name, role, password, is_active) VALUES ('local-c2', $1, 'localcashier', 'Local Cashier', 'pos_cashier', $2, true)`, [t, hash]);
    const branch = (await rows(d.url, `SELECT id FROM shop_branches WHERE tenant_id = $1 ORDER BY created_at, id LIMIT 1`, [t]))[0].id;
    await rows(d.url, `INSERT INTO shop_terminals (tenant_id, code, name, branch_id) VALUES ($1, 'T-LOCAL-2', 'Local counter 2', $2)`, [t, branch]);
    const pid = (await rows(d.url, `INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Local only item', 'LOCAL-ONLY', 10, 5) RETURNING id`, [t]))[0].id;
    await rows(d.url, `INSERT INTO shop_bank_accounts (tenant_id, name) VALUES ($1, 'Local bank')`, [t]);
    const term = (await rows(d.url, `SELECT id FROM shop_terminals WHERE tenant_id = $1 AND code = 'T-LOCAL-2'`, [t]))[0].id;
    await rows(d.url, `INSERT INTO cashier_shifts (tenant_id, cashier_id, terminal_id, status, opening_cash) VALUES ($1, $2, $3, 'open', 50)`, [t, 'local-c2', term]);
    await rows(d.url, `INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ('local-mc-1', $1, 'Local mobile customer', '0300-5550000', 'MOBILE')`, [t]);
    const mc = (await rows(d.url, `INSERT INTO mobile_customers (id, tenant_id, phone) VALUES ('local-mc-1', $1, '0300-5550000') RETURNING id`, [t]))[0].id;
    const mo = (await rows(d.url, `INSERT INTO mobile_orders (tenant_id, customer_id, order_number, branch_id) VALUES ($1, $2, 'MO-LOCAL-1', $3) RETURNING id`, [t, mc, branch]))[0].id;
    await rows(d.url, `INSERT INTO mobile_order_items (tenant_id, order_id, product_id, product_name, product_sku, quantity, unit_price, subtotal) VALUES ($1, $2, $3, 'Local only item', 'LOCAL-ONLY', 1, 10, 10)`, [t, mo, pid]);
    fs.mkdirSync(path.join(d.uploads, 'category'), { recursive: true });
    fs.writeFileSync(path.join(d.uploads, 'product', 'local-old.jpg'), Buffer.from('a picture only the old shop knew'));
    fs.writeFileSync(path.join(d.uploads, 'category', 'old-icon.png'), Buffer.from('an old category icon'));
    return d;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = base;
    S = await services();
    ({ shop: A, info: infoA } = await buildShop(S, 'ra'));
    ({ shop: B } = await buildShop(S, 'rb'));
    shops.push(A, B);
    putFiles(srcUploads, 'ra');
    putFiles(srcUploads, 'rb');
    // the two shops' pictures must differ, or every picture of the backup would already be there
    const png2 = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`payload-${tag}`), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);
    fs.writeFileSync(path.join(srcUploads, 'product', 'only-ra.png'), png2('ra'));
    fs.writeFileSync(path.join(srcUploads, 'product', 'only-rb.png'), png2('rb'));
    fs.writeFileSync(path.join(srcUploads, 'product', 'abs.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 9), Buffer.from([0xff, 0xd9])]));
    const ex = async (shop: Shop, name: string) => {
      const out = path.join(dir, name);
      await exportShopBackup({ connectionString: base!, tenantId: shop.tenantId, outPath: out, passphrase: PASS, kdf: KDF, files: new LocalFilesSource(srcUploads), source: { edition: 'simple', appVersion: 'test' }, toolVersion: 'test', stageDir: path.join(dir, `stage-${name}`) });
      return out;
    };
    backupA = await ex(A, 'a.myshopbackup');
    backupB = await ex(B, 'b.myshopbackup');
  }, 240_000);

  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    for (const n of dests) await dropDb(base!, n);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // ---- the guard that keeps the replacement complete --------------------------------------------------------------------------------------------

  it('SCHEMA GUARD: every tenant table a backup does not carry that would block deleting carried rows (NO ACTION) is purged first', async () => {
    const carried = new Set(restorableTables());
    const r = await rows(base!, `SELECT cl.relname AS child, pl.relname AS parent FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pl ON pl.oid = con.confrelid JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE con.contype = 'f' AND n.nspname = 'public' AND con.confdeltype IN ('a', 'r')`);
    const blockers = new Set(r.filter((x) => carried.has(x.parent) && !carried.has(x.child) && !['users', 'shop_terminals', 'audit_log', 'user_sessions'].includes(x.child) && !['tenants', 'users', 'shop_terminals'].includes(x.parent)).map((x) => x.child as string));
    for (const c of blockers) expect(PURGE_BEFORE_REPLACE, `${c} blocks the replacement and is not purged`).toContain(c);
  });

  // ---- preview and confirmation ---------------------------------------------------------------------------------------------------------------

  it('PREVIEW: a used shop is "current data that will be replaced", with the current figures beside the backup, and needs the explicit confirmation', async () => {
    const d = await usedDest('preview');
    const before = await counts(d.url);
    const p = await previewRestore(d.env, backupA, PASS, { acknowledgeUserCollisions: true });
    expect(p.destination).toMatchObject({ hasBusinessData: true, seedOnly: false, localUsers: 2 });
    expect(p.destination.replaces.find((r) => r.table === 'shop_products')?.count).toBe(7); // 6 of the old shop + the local item
    expect(p.destination.replaces.some((r) => r.table === 'shop_bank_accounts')).toBe(true);
    expect(p.destination.replaces.some((r) => r.table === 'cashier_shifts')).toBe(true);
    expect(p.requiredAcknowledgements).toContain('acknowledgeReplace');
    expect(p.canRestore).toBe(false);
    expect(p.findings.find((f) => f.code === 'REPLACE_NOT_CONFIRMED')?.severity).toBe('block');
    expect(p.current['SKUs']).toBe(7);
    expect(p.contents['SKUs']).toBe(6);
    expect(Number(p.current['Product pictures found'])).toBeGreaterThan(0);
    // not a "cannot be restored here": no structural block
    expect(p.findings.filter((f) => f.severity === 'block').map((f) => f.code)).toEqual(['REPLACE_NOT_CONFIRMED']);
    const ack = await previewRestore(d.env, backupA, PASS, { acknowledgeUserCollisions: true, acknowledgeReplace: true });
    expect(ack.canRestore).toBe(true);
    expect(ack.findings.find((f) => f.code === 'REPLACE_NOT_CONFIRMED')?.severity).toBe('info');
    expect(await counts(d.url)).toEqual(before); // a preview writes nothing
    // staging without the confirmation is refused before anything is loaded
    await expect(stageRestore(d.env, backupA, PASS, { acknowledgeUserCollisions: true })).rejects.toMatchObject({ code: 'ACKNOWLEDGEMENT_REQUIRED' });
    expect(await counts(d.url)).toEqual(before);
    // a freshly set-up shop needs no such confirmation
    const fresh = await newDest('fresh');
    const pf = await previewRestore(fresh.env, backupA, PASS, {});
    expect(pf.destination).toMatchObject({ hasBusinessData: false, seedOnly: true });
    expect(pf.requiredAcknowledgements).not.toContain('acknowledgeReplace');
  }, 240_000);

  // ---- the replacement itself --------------------------------------------------------------------------------------------------------------------

  const R: { d?: Dest; before?: Record<string, number>; oldUploads?: Record<string, string>; outcome?: Awaited<ReturnType<typeof activateRestore>>; staged?: Awaited<ReturnType<typeof stageRestore>> } = {};

  it('REPLACE: the safety backup is made first, while the shop is untouched; the result matches the backup\'s own controls exactly', async () => {
    const d = await usedDest('main');
    R.d = d;
    R.before = await counts(d.url);
    R.oldUploads = uploadsSnapshot(d.uploads);
    expect(Object.keys(R.oldUploads).some((k) => k.endsWith('local-old.jpg'))).toBe(true);
    const staged = await stageRestore(d.env, backupA, PASS, decisions);
    R.staged = staged;
    expect(d.safety.calls).toBe(0); // staging touched nothing
    expect(await counts(d.url)).toEqual(R.before); // staging lives in its own schema; the shop is as it was
    const out = await activateRestore(d.env, staged);
    R.outcome = out;
    expect(d.safety.calls).toBe(1);
    expect(d.safety.atCall).toEqual({ shop_products: 7, shop_sales: 2 }); // taken against the OLD shop
    expect(out.committed).toBe(true);
    expect(out.report.ok).toBe(true);
    expect(out.report.controls.differences).toEqual([]);
    expect(out.report.controls.compared).toBeGreaterThan(100);
    expect(out.report.integrity.restoreDefects).toEqual([]);
    expect(out.preRestoreBackup).toBe('safety-main-1.dump');
  }, 240_000);

  it('REPLACE: old products are gone, incoming products are there, customers/suppliers/history equal the backup row by row; nothing was merged', async () => {
    const d = R.d!;
    const skus = (await rows(d.url, `SELECT sku FROM shop_products ORDER BY sku`)).map((r) => r.sku);
    expect(skus).toEqual((await S.db.query(`SELECT sku FROM shop_products WHERE tenant_id = $1 ORDER BY sku`, [A.tenantId])).map((r: any) => r.sku));
    expect(skus).toContain('ONLY-RA');
    expect(skus).not.toContain('ONLY-RB');
    expect(skus).not.toContain('LOCAL-ONLY');
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_bank_accounts WHERE name = 'Local bank'`))[0].n).toBe(0);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM mobile_orders`))[0].n).toBe(0); // the old shop's mobile orders went with its business data
    const skip: Record<string, string[]> = { shop_products: ['image_url'], shop_inventory: ['quantity_reserved'], cashier_shifts: ['restored_historical'] };
    const tables = ['accounts', 'categories', 'shop_products', 'shop_inventory', 'shop_inventory_movements', 'inventory_batches', 'shop_vendors', 'purchase_bills', 'purchase_bill_items', 'purchase_bill_payments', 'supplier_payments', 'contacts', 'khata_ledger', 'shop_sales', 'shop_sale_items', 'journal_entries', 'ledger_entries', 'expenses', 'expense_categories', 'shop_loyalty_members', 'cashier_shifts', 'shop_warehouses', 'shop_branches'];
    for (const t of tables) {
      const cols = tableGraph(t).columns.map((c) => c.name).filter((c) => c !== 'tenant_id' && !(skip[t] ?? []).includes(c)).map((c) => `"${c}"`).join(', ');
      const fp = (tenant: string) => `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id), '')) AS h FROM (SELECT ${cols} FROM "${t}" WHERE tenant_id = '${tenant}') x`;
      expect((await rows(d.url, fp(d.tenant)))[0], t).toEqual((await S.db.query(fp(A.tenantId)))[0]);
    }
    // no row of the replaced shop survives in any carried table (apart from the local accounts and terminals)
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_sales WHERE sale_number IN (SELECT sale_number FROM shop_sales GROUP BY sale_number HAVING COUNT(*) > 1)`))[0].n).toBe(0);
  });

  it('REPLACE: the pictures are exactly the backup\'s; the old shop\'s pictures that the backup does not use are removed after the commit', async () => {
    const d = R.d!;
    const now = uploadsSnapshot(d.uploads);
    expect(Object.keys(now).some((k) => k.endsWith('local-old.jpg') || k.endsWith('old-icon.png'))).toBe(false);
    const refs = (await rows(d.url, `SELECT image_url FROM shop_products WHERE image_url IS NOT NULL`)).map((r) => String(r.image_url).replace(/^\/uploads\//, ''));
    for (const r of refs) expect(now[r], r).toBeTruthy();
    expect(Object.keys(now).sort()).toEqual([...new Set([...refs, ...(await rows(d.url, `SELECT logo_url FROM tenants`)).map((r) => String(r.logo_url).replace(/^\/uploads\//, ''))])].sort());
    expect(R.outcome!.report.files.removedOld).toBeGreaterThan(0);
    expect(R.outcome!.report.files).toMatchObject({ mismatches: [] });
  });

  it('REPLACE: the local owner and local accounts survive and still sign in; the local terminal stays active; Cloud authentication does not survive', async () => {
    const d = R.d!;
    const users = await rows(d.url, `SELECT id, username, is_active, restored_historical, password, pin_hash FROM users ORDER BY restored_historical, username`);
    const local = users.filter((u) => !u.restored_historical);
    expect(local.map((u) => u.username).sort()).toEqual(['localcashier', 'owner']);
    const owner = local.find((u) => u.username === 'owner')!;
    expect(owner).toMatchObject({ id: d.ownerId, is_active: true, password: d.ownerHash });
    expect(await bcrypt.compare('local-pass-123', local.find((u) => u.username === 'localcashier')!.password)).toBe(true);
    const hist = users.filter((u) => u.restored_historical);
    expect(hist.length).toBe(Number((await S.db.query(`SELECT COUNT(*)::int AS n FROM users WHERE tenant_id = $1`, [A.tenantId]))[0].n));
    expect(hist.every((u) => !u.is_active && u.password === null && u.pin_hash === null)).toBe(true);
    // sessions/tokens are not part of a backup; nothing restored can sign in
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM users WHERE restored_historical AND password IS NOT NULL`))[0].n).toBe(0);
    const terms = await rows(d.url, `SELECT code, restored_historical, branch_id FROM shop_terminals ORDER BY restored_historical, code`);
    const active = terms.filter((t) => !t.restored_historical);
    expect(active.map((t) => t.code).sort()).toEqual(['T-LOCAL-2', 'T-MAIN-01']);
    expect(active.every((t) => t.branch_id === infoA.branch)).toBe(true); // moved to the restored branch, not deleted with the old one
    expect(R.outcome!.report.seedReplacement.kept).toContain('local user accounts');
  });

  it('REPLACE: the restored shop works as a Standalone shop (the day opens and closes; the local owner is the signed-in user)', async () => {
    const d = R.d!;
    // the old open shift of the replaced shop is gone and the restored (historical) open shift does not block today
    const shifts = await rows(d.url, `SELECT status, restored_historical FROM cashier_shifts ORDER BY 1, 2`);
    expect(shifts.every((s) => s.restored_historical)).toBe(true);
    // Review H (time zone): the source here is the shared test database, and its declared zone is the one recorded when that
    // database was first migrated (migration 093 takes the session TimeZone). These assertions are about a Karachi source, so
    // that is checked as a precondition, with the reason, instead of failing later on a different zone. The source's
    // declaration cannot be changed here without misreading the rows already stored in it.
    expect(await zoneOf(base!), 'precondition: migrate the test database under Asia/Karachi (PGOPTIONS=-c timezone=Asia/Karachi)').toBe('Asia/Karachi');
    expect(await zoneOf(d.url)).toBe('Asia/Karachi');
  });

  it('REPLACE AGAIN: restoring the same backup over the shop it created works and keeps one record of that backup', async () => {
    const d = R.d!;
    d.safety.calls = 0;
    const st = await stageRestore(d.env, backupA, PASS, decisions);
    const out = await activateRestore(d.env, st);
    expect(out.report.ok).toBe(true);
    expect(out.report.controls.differences).toEqual([]);
    expect(d.safety.atCall).toMatchObject({ shop_products: 6, shop_sales: 2 });
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM restore_records WHERE content_hash = $1`, [st.manifest.contentHash]))[0].n).toBe(1);
    expect((await rows(d.url, `SELECT restore_id FROM restore_records WHERE content_hash = $1`, [st.manifest.contentHash]))[0].restore_id).toBe(st.id);
  }, 240_000);

  // ---- failure leaves the destination untouched ---------------------------------------------------------------------------------------------------

  async function expectUntouched(d: Dest, before: { rows: Record<string, number>; files: Record<string, string>; zone: string }) {
    expect(await counts(d.url)).toEqual(before.rows);
    expect(uploadsSnapshot(d.uploads)).toEqual(before.files);
    expect(await zoneOf(d.url)).toBe(before.zone);
    expect((await rows(d.url, `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'restore_stage_%'`)).length).toBe(0);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_products WHERE sku = 'LOCAL-ONLY'`))[0].n).toBe(1);
  }
  const snapshot = async (d: Dest) => ({ rows: await counts(d.url), files: uploadsSnapshot(d.uploads), zone: await zoneOf(d.url) });

  it('STAGING FAILURE (wrong passphrase, damaged file, hostile content) leaves the used shop untouched', async () => {
    const d = await usedDest('stagefail');
    const before = await snapshot(d);
    await expect(stageRestore(d.env, backupA, 'a different passphrase', decisions)).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    const bytes = Buffer.from(fs.readFileSync(backupA));
    bytes[Math.floor(bytes.length * 0.6)] ^= 0x10;
    const dmg = path.join(dir, 'damaged-a.myshopbackup');
    fs.writeFileSync(dmg, bytes);
    await expect(stageRestore(d.env, dmg, PASS, decisions)).rejects.toMatchObject({ code: 'DAMAGED' });
    // a well-formed backup whose staged copy does not pass validation (an orphan foreign key)
    const { openBackup, EntryStager, writeBackup } = await import('../container.js');
    const r = await openBackup(backupA, { passphrase: PASS });
    const m: any = JSON.parse(JSON.stringify(await r.manifest()));
    const entries = new Map<string, Buffer>();
    for await (const e of r.entries()) entries.set(e.name, await e.buffer());
    await r.close();
    const lines = entries.get('data/shop_sale_items.ndjson')!.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    lines[0].product_id = 'no-such-product';
    entries.set('data/shop_sale_items.ndjson', Buffer.from(lines.map((x) => JSON.stringify(x)).join('\n') + '\n'));
    const st = new EntryStager(path.join(dir, 'st-orphan'));
    for (const info of m.entries as { name: string; kind: any }[]) await st.addBuffer(info.name, info.kind, entries.get(info.name)!);
    const { entries: _e, contentHash: _c, format: _f, version: _v, minReaderVersion: _m, ...rest } = m;
    const hostile = path.join(dir, 'orphan-a.myshopbackup');
    await writeBackup(hostile, rest, st.entries, { passphrase: PASS, kdf: KDF });
    st.cleanup();
    await expect(stageRestore(d.env, hostile, PASS, decisions)).rejects.toMatchObject({ code: 'STAGING_VALIDATION_FAILED' });
    await expectUntouched(d, before);
    expect(d.safety.calls).toBe(0);
  }, 300_000);

  it('RECONCILIATION FAILURE after the replacement was prepared rolls everything back: rows, files, zone, records', async () => {
    const d = await usedDest('reconfail');
    const before = await snapshot(d);
    const recordsBefore = (await rows(d.url, `SELECT COUNT(*)::int AS n FROM restore_records`))[0].n;
    const st = await stageRestore(d.env, backupA, PASS, decisions);
    await rows(d.url, `UPDATE ${st.schema}.shop_sales SET grand_total = grand_total + 1 WHERE id = $1`, [infoA.sale]);
    const err = await activateRestore(d.env, st).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreBlocked);
    expect(err.code).toBe('RECONCILIATION_FAILED');
    expect(d.safety.calls).toBe(1);
    await rows(d.url, `DROP SCHEMA ${st.schema} CASCADE`);
    await expectUntouched(d, before);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM restore_records`))[0].n).toBe(recordsBefore);
    expect(fs.existsSync(path.join(st.workDir, 'INTENT.json'))).toBe(false);
    await discardStaging(d.env, { schema: st.schema, workDir: st.workDir }).catch(() => undefined);
  }, 240_000);

  describe('a crash during the replacement resolves to the complete old shop or the complete restored shop, never a mixture', () => {
    for (const point of ['after-intent', 'after-files', 'before-commit'] as const) {
      it(`${point}: recovery returns the complete OLD shop (its files too)`, async () => {
        const d = await usedDest(`crash-${point}`);
        const before = await snapshot(d);
        const st = await stageRestore(d.env, backupA, PASS, decisions);
        await expect(activateRestore(d.env, st, { at: (p) => { if (p === point) throw new SimulatedCrash(p); } })).rejects.toBeInstanceOf(SimulatedCrash);
        if (point !== 'after-intent') expect(Object.keys(uploadsSnapshot(d.uploads)).length).toBeGreaterThan(Object.keys(before.files).length); // the new files were placed beside the old ones
        const rec = await recoverRestores(d.env);
        expect(rec).toMatchObject({ rolledBack: [st.id], rolledForward: [] });
        await expectUntouched(d, before);
        expect((await recoverRestores(d.env)).nothingToDo).toBe(true);
      }, 240_000);
    }

    it('after-commit: recovery completes the RESTORED shop (old files removed, new files complete)', async () => {
      const d = await usedDest('crash-after-commit');
      const st = await stageRestore(d.env, backupA, PASS, decisions);
      await expect(activateRestore(d.env, st, { at: (p) => { if (p === 'after-commit') throw new SimulatedCrash(p); } })).rejects.toBeInstanceOf(SimulatedCrash);
      expect(Object.keys(uploadsSnapshot(d.uploads)).some((k) => k.endsWith('local-old.jpg'))).toBe(true); // the crash came before the old files were cleaned
      const lost = Object.keys(uploadsSnapshot(d.uploads)).find((k) => /\/fb-/.test(k))!;
      fs.rmSync(path.join(d.uploads, lost), { force: true }); // and a new file went missing
      const rec = await recoverRestores(d.env);
      expect(rec).toMatchObject({ rolledForward: [st.id], rolledBack: [] });
      const now = uploadsSnapshot(d.uploads);
      expect(Object.keys(now).some((k) => k.endsWith('local-old.jpg') || k.endsWith('old-icon.png'))).toBe(false);
      expect(now[lost]).toBeTruthy();
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_products WHERE sku = 'LOCAL-ONLY'`))[0].n).toBe(0);
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_sales`))[0].n).toBe(2);
    }, 240_000);
  });

  it('a file that exists under a placed name with other content stops the restore before any change', async () => {
    const d = await usedDest('conflict');
    const st = await stageRestore(d.env, backupA, PASS, decisions);
    const target = [...st.localPaths.values()][0];
    fs.mkdirSync(path.dirname(path.join(d.uploads, target.path.replace(/^\/uploads\//, ''))), { recursive: true });
    fs.writeFileSync(path.join(d.uploads, target.path.replace(/^\/uploads\//, '')), 'different content');
    const before = await snapshot(d);
    await expect(activateRestore(d.env, st)).rejects.toMatchObject({ code: 'FILE_NAME_CONFLICT' });
    expect(await counts(d.url)).toEqual(before.rows);
    expect(uploadsSnapshot(d.uploads)).toEqual(before.files);
    await discardStaging(d.env, st).catch(() => undefined);
  }, 240_000);
});
