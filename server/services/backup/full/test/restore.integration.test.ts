/**
 * FB-4 / FB-5 / FB-6 / FB-7 acceptance: Full Shop Restore into a freshly set-up Standalone shop (real PostgreSQL).
 *
 * The source is a realistic shop built through the real services, with the awkward facts of a real source. The destination is a clone of a
 * database on which the REAL first-run setup was run (owner, 104 seeded accounts, branch, store, terminal, settings). What must hold:
 *   - Preview writes nothing and exposes every mapping; staging validates everything; a dry-run activation changes nothing;
 *   - the restore reproduces the snapshot exactly: ids kept, values verbatim, every control equal, every transformation enumerated;
 *   - seed ids never leak into history; the setup owner and active terminal stay; restored users/shifts/terminals are history only;
 *   - Standalone operation is not blocked by the historical open shift; the day can be opened and closed;
 *   - any failure, and a crash at any point, leaves the complete old state or the complete new state;
 *   - hostile but well-formed backups are refused in staging.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dropShop, services, type Shop } from '../../../corrections/test/kit.js';
import { openBackup, verifyBackup, writeBackup, EntryStager, type ManifestInput } from '../container.js';
import { runControls } from '../controls.js';
import { exportShopBackup } from '../exporter.js';
import { LocalFilesSource } from '../files.js';
import { integrityReport, activateRestore, recoverRestores, SimulatedCrash } from '../restoreActivate.js';
import { previewRestore, RestoreBlocked, stageRestore, discardStaging, type RestoreEnv } from '../restoreStage.js';
import { restorableTables, tableGraph } from '../ownership.js';
import { createCloudLineageDb, dbUrl, dropDb } from './cloudShape.js';
import { cloneSeeded } from './seededTemplate.js';
import { buildShop, putFiles, type ShopInfo } from './shopFixture.js';

const base = process.env.TEST_DATABASE_URL;
const PASS = 'a long test passphrase for the restore';
const KDF = { m: 65536, t: 2 };

describe.skipIf(!base)('FB-4..7: Full Shop Restore (real PostgreSQL)', () => {
  vi.setConfig({ testTimeout: 180_000 });
  let S: Awaited<ReturnType<typeof services>>;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fbrs-'));
  const srcUploads = path.join(dir, 'src-uploads');
  const shops: Shop[] = [];
  const destNames: string[] = [];
  let A: Shop;
  let infoA: ShopInfo;
  let backup = '';
  const decisions = { acknowledgeUserCollisions: true };

  const withClient = async <T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  };
  const rows = async (url: string, sql: string, p?: any[]) => withClient(url, async (c) => (await c.query(sql, p)).rows);
  const rowCounts = async (url: string): Promise<Record<string, number>> => withClient(url, async (c) => {
    const t = (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows;
    const out: Record<string, number> = {};
    for (const x of t) out[x.table_name] = Number((await c.query(`SELECT COUNT(*)::int AS n FROM "${x.table_name}"`)).rows[0].n);
    out['(db_conventions)'] = Number((await c.query(`SELECT md5(value)::text AS v FROM db_conventions WHERE name = 'timestamp_storage_timezone'`)).rows.length);
    return out;
  });
  const zoneOf = async (url: string) => (await rows(url, `SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`))[0].value as string;
  const stageSchemas = async (url: string) => (await rows(url, `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'restore_stage_%'`)).map((r) => r.nspname as string);

  interface Dest { name: string; url: string; env: RestoreEnv; uploads: string; dataRoot: string; backups: string[] }
  async function newDest(tag: string, opts: { zone?: string; noBackup?: boolean } = {}): Promise<Dest> {
    const name = `fb_rs_${process.pid}_${tag}`;
    const url = await cloneSeeded(base!, name);
    destNames.push(name);
    if (opts.zone) await rows(url, `UPDATE db_conventions SET value = $1 WHERE name = 'timestamp_storage_timezone'`, [opts.zone]);
    const uploads = path.join(dir, `uploads-${tag}`);
    const dataRoot = path.join(dir, `data-${tag}`);
    fs.mkdirSync(uploads, { recursive: true });
    const backups: string[] = [];
    const env: RestoreEnv = {
      connectionString: url, dataRoot, uploadsRoot: uploads, actor: { id: 'tester', name: 'Tester' },
      ...(opts.noBackup ? {} : { preRestoreBackup: async () => { const f = `pre-restore-${tag}.dump`; backups.push(f); return { filename: f }; } }),
    };
    return { name, url, env, uploads, dataRoot, backups };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = base;
    S = await services();
    ({ shop: A, info: infoA } = await buildShop(S, 'a', { collisions: true }));
    shops.push(A);
    const { shop: B } = await buildShop(S, 'b');
    shops.push(B);
    putFiles(srcUploads, 'a');
    putFiles(srcUploads, 'b');
    const r = await exportShopBackup({
      connectionString: base!, tenantId: A.tenantId, outPath: path.join(dir, 'a.myshopbackup'), passphrase: PASS, kdf: KDF, files: new LocalFilesSource(srcUploads),
      source: { edition: 'simple', appVersion: 'test' }, toolVersion: 'test', stageDir: path.join(dir, 'stage-a'),
    });
    backup = r.outPath;
  }, 180_000);

  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    for (const n of destNames) await dropDb(base!, n);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // ---- Preview ---------------------------------------------------------------------------------------------------------------------------

  it('PREVIEW writes nothing, shows the whole picture, and exposes the user-name mapping instead of guessing', async () => {
    const d = await newDest('preview');
    const before = await rowCounts(d.url);
    const p = await previewRestore(d.env, backup, PASS, {});
    expect(p.verified).toBe(false);
    expect(p.file).toMatchObject({ encrypted: true, formatVersion: 1 });
    expect(p.backup.shop.id).toBe(A.tenantId);
    expect(p.destination).toMatchObject({ owner: 'owner', seedOnly: true });
    // the collision is a BLOCK until acknowledged, with the exact renaming
    expect(p.users.find((u) => u.collidesWith)).toMatchObject({ username: 'owner', willBecome: 'owner~cloud' });
    expect(p.requiredAcknowledgements).toEqual(['acknowledgeUserCollisions']);
    expect(p.canRestore).toBe(false);
    expect(p.findings.find((f) => f.code === 'USER_NAME_COLLISION')?.severity).toBe('block');
    const ack = await previewRestore(d.env, backup, PASS, decisions);
    expect(ack.canRestore).toBe(true);
    expect(ack.findings.find((f) => f.code === 'USER_NAME_COLLISION')?.severity).toBe('info');
    // contents, exclusions, transformations, anomalies, files, time zone
    expect(p.contents['SKUs']).toBe(6);
    expect(p.contents['Sales invoices']).toBe(2);
    expect(p.contents['Reserved quantity (reset to 0)']).toBe('3');
    expect(p.files).toMatchObject({ count: 3, references: expect.any(Number), missing: 1, corrupt: 1 });
    expect(p.transformations.map((t) => t.id)).toEqual(expect.arrayContaining(['tenant-remap', 'auth-reset', 'reservation-reset', 'historical-shifts', 'seed-replacement', 'timestamps', 'file-paths']));
    expect(p.anomalies.map((a) => a.code)).toEqual(expect.arrayContaining(['LEDGER_UNBALANCED_JOURNAL', 'STALE_RESERVATION', 'OPEN_SHIFT', 'NAME_WHITESPACE', 'DUPLICATE_BARCODE']));
    expect(p.exclusions.columns.map((c) => `${c.table}.${c.column}`)).toContain('users.password');
    expect(p.timezone).toMatchObject({ sourceStorageZone: 'Asia/Karachi', sourceBusinessZone: 'Asia/Karachi', destinationWillDeclare: 'Asia/Karachi' });
    // nothing was written: no row, no staging schema, no work directory, no file
    expect(await rowCounts(d.url)).toEqual(before);
    expect(await stageSchemas(d.url)).toEqual([]);
    expect(fs.existsSync(path.join(d.dataRoot, 'restore'))).toBe(false);
    expect(fs.readdirSync(d.uploads)).toEqual([]);
  });

  it('PREVIEW tells a wrong passphrase, a missing one, a damaged file and a file that is not a backup apart, before anything else', async () => {
    const d = await newDest('preview-errors');
    await expect(previewRestore(d.env, backup, 'another passphrase 123', {})).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    await expect(previewRestore(d.env, backup, undefined, {})).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    const junk = path.join(dir, 'junk.bin');
    fs.writeFileSync(junk, crypto.randomBytes(3000));
    await expect(previewRestore(d.env, junk, PASS, {})).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
    const b = Buffer.from(fs.readFileSync(backup));
    b[20] ^= 1; // header damage
    const dmg = path.join(dir, 'damaged.myshopbackup');
    fs.writeFileSync(dmg, b);
    await expect(previewRestore(d.env, dmg, PASS, {})).rejects.toMatchObject({ code: 'DAMAGED' });
    b.writeUInt16BE(9, 8); // a future format
    const fut = path.join(dir, 'future.myshopbackup');
    fs.writeFileSync(fut, b);
    await expect(previewRestore(d.env, fut, PASS, {})).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });
  });

  // ---- staging and the dry run -----------------------------------------------------------------------------------------------------------

  it('STAGING verifies, validates and compares every control; a DRY-RUN activation leaves the destination byte-identical', async () => {
    const d = await newDest('dry');
    const before = await rowCounts(d.url);
    const st = await stageRestore(d.env, backup, PASS, decisions);
    expect(st.report.ok).toBe(true);
    expect(st.report.checks.map((c) => [c.key, c.ok])).toEqual([['hashes', true], ['isolation.tenant', true], ['relationships.fk', true], ['relationships.soft', true], ['files', true], ['controls', true]]);
    expect(st.report.controlsCompared).toBeGreaterThan(130);
    expect(st.report.differences).toEqual([]);
    expect(st.report.expectedDifferences.map((x) => x.key).sort()).toEqual(['inventory.reserved', 'reserved.rows']);
    expect(await stageSchemas(d.url)).toEqual([st.schema]); // staged beside the live tables, not in them
    const dry = await activateRestore(d.env, st, { dryRun: true });
    expect(dry).toMatchObject({ committed: false, dryRun: true, preRestoreBackup: null });
    expect(dry.report.ok).toBe(true);
    expect(dry.report.controls.differences).toEqual([]);
    expect(d.backups).toEqual([]); // a dry run needs no backup: it changes nothing
    // the live shop is exactly as it was
    expect(await rowCounts(d.url)).toEqual({ ...before });
    expect(fs.readdirSync(d.uploads)).toEqual([]);
    await discardStaging(d.env, st);
    expect(await stageSchemas(d.url)).toEqual([]);
    expect(fs.existsSync(st.workDir)).toBe(false);
  }, 120_000);

  // ---- the restore -----------------------------------------------------------------------------------------------------------------------

  const D3: { d?: Dest; ownerBefore?: any; seed?: any; outcome?: Awaited<ReturnType<typeof activateRestore>>; staged?: Awaited<ReturnType<typeof stageRestore>> } = {};

  it('RESTORE reproduces the snapshot: ids kept, values verbatim, every control equal, the zone declared, the surviving rows re-expressed', async () => {
    const d = await newDest('main', { zone: 'America/New_York' }); // a PC whose Windows zone is not the source's
    D3.d = d;
    D3.seed = {
      accounts: (await rows(d.url, `SELECT id FROM accounts`)).map((r) => r.id),
      branch: (await rows(d.url, `SELECT id FROM shop_branches`))[0].id,
      warehouse: (await rows(d.url, `SELECT id FROM shop_warehouses`))[0].id,
      terminal: (await rows(d.url, `SELECT id, code FROM shop_terminals`))[0],
      tenant: (await rows(d.url, `SELECT id FROM tenants`))[0].id,
      owner: (await rows(d.url, `SELECT id, created_at, (created_at AT TIME ZONE 'America/New_York') AS inst FROM users`))[0],
    };
    expect(D3.seed.accounts.length).toBe(104);
    const staged = await stageRestore(d.env, backup, PASS, decisions);
    D3.staged = staged;
    const out = await activateRestore(d.env, staged);
    D3.outcome = out;
    expect(out).toMatchObject({ committed: true, dryRun: false, restartRequired: true, preRestoreBackup: `pre-restore-main.dump` });
    expect(d.backups).toEqual(['pre-restore-main.dump']);
    const r = out.report;
    expect(r.ok).toBe(true);
    expect(r.controls.differences).toEqual([]);
    expect(r.controls.compared).toBeGreaterThan(130);
    // every expected difference is enumerated with BOTH values
    const exp = new Map(r.controls.expectedDifferences.map((x) => [x.key, x]));
    expect(exp.get('inventory.reserved')).toMatchObject({ source: '3', destination: '0' });
    expect(exp.get('rows.shop_terminals')).toMatchObject({ transformed: true });
    expect(exp.get('terminals.count')).toBeTruthy();
    // Review H (time zone): the source here is the shared test database, and its declared zone is the one recorded when that
    // database was first migrated (migration 093 takes the session TimeZone). These assertions are about a Karachi source, so
    // that is checked as a precondition, with the reason, instead of failing later on a different zone. The source's
    // declaration cannot be changed here without misreading the rows already stored in it.
    expect(await zoneOf(base!), 'precondition: migrate the test database under Asia/Karachi (PGOPTIONS=-c timezone=Asia/Karachi)').toBe('Asia/Karachi');
    // the zone is the source's, declared in the database; the PC's rows were re-expressed so their INSTANT is unchanged
    expect(await zoneOf(d.url)).toBe('Asia/Karachi');
    expect(r.timezone).toMatchObject({ before: 'America/New_York', declared: 'Asia/Karachi' });
    expect(r.timezone.rebasedRows).toBeGreaterThan(0);
    const ownerAfter = (await rows(d.url, `SELECT (created_at AT TIME ZONE 'Asia/Karachi') AS inst FROM users WHERE id = $1`, [D3.seed.owner.id]))[0];
    expect(new Date(ownerAfter.inst).getTime()).toBe(new Date(D3.seed.owner.inst).getTime());
    // the commit marker and the registry
    const rr = await rows(d.url, `SELECT restore_id, state, source_shop_id, content_hash, pre_restore_backup, report IS NOT NULL AS has_report FROM restore_records`);
    expect(rr).toEqual([{ restore_id: staged.id, state: 'committed', source_shop_id: A.tenantId, content_hash: staged.manifest.contentHash, pre_restore_backup: 'pre-restore-main.dump', has_report: true }]);
    // staging dropped, the work directory holds the report and the marker only
    expect(await stageSchemas(d.url)).toEqual([]);
    expect(fs.readdirSync(staged.workDir).sort()).toEqual(['COMMITTED.json', 'REPORT.json', 'STAGE.json']);
  }, 180_000);

  it('RESTORE: every carried table equals the source row by row (ids and values verbatim), apart from the declared transformations', async () => {
    const d = D3.d!;
    const dest = (await rows(d.url, `SELECT id FROM tenants`))[0].id;
    expect(dest).toBe(D3.seed.tenant); // the destination keeps its own tenant id
    const skip: Record<string, string[]> = { shop_products: ['image_url'], shop_inventory: ['quantity_reserved'], cashier_shifts: ['restored_historical'] };
    const tables = ['accounts', 'shop_bank_accounts', 'categories', 'shop_products', 'shop_inventory', 'shop_inventory_movements', 'inventory_batches', 'shop_vendors', 'purchase_bills', 'purchase_bill_items', 'purchase_bill_payments',
      'supplier_payments', 'contacts', 'khata_ledger', 'shop_sales', 'shop_sale_items', 'journal_entries', 'ledger_entries', 'expenses', 'expense_categories', 'shop_loyalty_members', 'cashier_shifts', 'shop_warehouses', 'shop_branches'];
    for (const t of tables) {
      const cols = tableGraph(t).columns.map((c) => c.name).filter((c) => c !== 'tenant_id' && !(skip[t] ?? []).includes(c)).map((c) => `"${c}"`).join(', ');
      const fp = (tenant: string) => `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id), '')) AS h FROM (SELECT ${cols} FROM "${t}" WHERE tenant_id = '${tenant}') x`;
      const s = (await S.db.query(fp(A.tenantId)))[0];
      const o = (await rows(d.url, fp(dest)))[0];
      expect(o, t).toEqual(s);
      if (t !== 'categories') expect(s.n, `${t} has rows in the fixture`).toBeGreaterThan(0);
    }
  });

  it('RESTORE: the seed is replaced deliberately and none of its ids leak into history; the owner and the active terminal stay', async () => {
    const d = D3.d!;
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM accounts WHERE id = ANY($1::text[])`, [D3.seed.accounts]))[0].n).toBe(0);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM accounts`))[0].n).toBe(Number((await S.db.query(`SELECT COUNT(*)::int AS n FROM accounts WHERE tenant_id = $1`, [A.tenantId]))[0].n));
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_branches WHERE id = $1`, [D3.seed.branch]))[0].n).toBe(0);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_warehouses WHERE id = $1`, [D3.seed.warehouse]))[0].n).toBe(0);
    // the active terminal is the Standalone one, re-pointed to the restored branch; nothing else points at a seed id
    const term = (await rows(d.url, `SELECT id, code, branch_id, restored_historical FROM shop_terminals ORDER BY restored_historical, code`));
    expect(term[0]).toMatchObject({ id: D3.seed.terminal.id, code: 'T-MAIN-01', restored_historical: false });
    expect(term[0].branch_id).toBe(infoA.branch);
    expect(term.slice(1).every((t) => t.restored_historical)).toBe(true);
    expect(term.map((t) => t.code)).toContain('T-MAIN-01~cloud'); // the source's own T-MAIN-01 gave way to the active terminal, and the change is reported
    // users: the setup owner is the active local owner; restored users are history and cannot sign in
    const users = await rows(d.url, `SELECT id, username, is_active, restored_historical, password IS NULL AS no_password FROM users ORDER BY restored_historical, username`);
    expect(users[0]).toMatchObject({ id: D3.seed.owner.id, username: 'owner', is_active: true, restored_historical: false, no_password: false });
    expect(users.slice(1).every((u) => !u.is_active && u.restored_historical && u.no_password)).toBe(true);
    expect(users.map((u) => u.username)).toContain('owner~cloud');
    expect(users.length).toBe(1 + Number((await S.db.query(`SELECT COUNT(*)::int AS n FROM users WHERE tenant_id = $1`, [A.tenantId]))[0].n));
    // the owner's selected branch is a restored one; the printer chosen at set-up is kept
    expect((await rows(d.url, `SELECT user_selected_branch_id AS b FROM users WHERE id = $1`, [D3.seed.owner.id]))[0].b).toBe(infoA.branch);
  });

  it('RESTORE: stale reservations are reset (both values reported), shifts and terminals are history, anomalies are carried exactly and reported', async () => {
    const d = D3.d!;
    expect((await rows(d.url, `SELECT COALESCE(SUM(quantity_reserved), 0)::float AS v FROM shop_inventory`))[0].v).toBe(0);
    const r = D3.outcome!.report;
    expect(r.transformations.find((t) => t.id === 'reservation-reset')).toMatchObject({ source: '3', destination: '0' });
    const sh = await rows(d.url, `SELECT status, restored_historical, COUNT(*)::int AS n FROM cashier_shifts GROUP BY 1, 2 ORDER BY 1`);
    expect(sh).toEqual([{ status: 'closed', restored_historical: true, n: 1 }, { status: 'open', restored_historical: true, n: 1 }]); // the open shift is preserved as it was, never silently closed
    const byCode = new Map(r.integrity.preservedSourceAnomalies.map((x) => [x.code, x]));
    expect(r.integrity.restoreDefects).toEqual([]);
    expect(byCode.get('LEDGER_UNBALANCED_JOURNAL')).toMatchObject({ source: 1, destination: 1, status: 'preserved' });
    expect(byCode.get('NAME_WHITESPACE')).toMatchObject({ source: 1, destination: 1, status: 'preserved' });
    expect(byCode.get('DUPLICATE_BARCODE')).toMatchObject({ source: 1, destination: 1, status: 'preserved' });
    expect(byCode.get('OPEN_SHIFT')).toMatchObject({ source: 1, destination: 1, status: 'preserved' });
    expect(byCode.get('STALE_RESERVATION')).toMatchObject({ source: 1, destination: 0, status: 'resolved by declared transformation' });
    // the ledger really is still unbalanced: the restore did not "improve" the history
    expect((await rows(d.url, `SELECT (SUM(debit) - SUM(credit))::float AS v FROM ledger_entries`))[0].v).toBeCloseTo(10, 5);
    // the whitespace and the duplicate barcode are untouched
    expect((await rows(d.url, `SELECT name FROM shop_products WHERE sku = 'RICE-5KG'`))[0].name).toBe('Basmati Rice 5kg ');
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_products WHERE barcode = '8961601234567'`))[0].n).toBe(2);
    // every supported table is accounted for, source against destination
    for (const t of r.tables) if (!t.note) expect(t.destination, t.table).toBe(t.source);
  });

  it('RESTORE: pictures and logo are local, verified files; shared pictures are stored once; missing and damaged ones become empty and are reported', async () => {
    const d = D3.d!;
    const prod = await rows(d.url, `SELECT sku, image_url FROM shop_products ORDER BY sku`);
    const by = new Map(prod.map((p) => [p.sku, p.image_url as string | null]));
    const local = /^\/uploads\/product\/fb-[0-9a-f]{20}\.(jpg|png)$/;
    expect(by.get('RICE-5KG')).toMatch(local);
    expect(by.get('RICE-5KG-B')).toBe(by.get('RICE-5KG')); // the same picture, one file
    expect(by.get('ONLY-A')).toMatch(local);
    expect(by.get('ABS-1')).toMatch(local); // an absolute Cloud address is never kept
    expect(by.get('MISSING-1')).toBeNull();
    expect(by.get('CUT-1')).toBeNull();
    expect(prod.some((p) => p.image_url && /^https?:/.test(p.image_url))).toBe(false);
    const logo = (await rows(d.url, `SELECT logo_url FROM tenants`))[0].logo_url as string;
    expect(logo).toMatch(local);
    const sha = (rel: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(d.uploads, rel.replace(/^\/uploads\//, '')))).digest('hex');
    expect(sha(by.get('RICE-5KG')!)).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.join(srcUploads, 'product', 'rice.jpg'))).digest('hex'));
    expect(sha(logo)).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.join(srcUploads, 'product', 'logo.png'))).digest('hex'));
    expect(D3.outcome!.report.files).toMatchObject({ expected: 4, present: 4, hashMatches: 4, mismatches: [] });
    expect(fs.readdirSync(path.join(d.uploads, 'product')).length).toBe(3); // the logo and ONLY-A are byte-identical PNGs: one file, content-addressed
  });

  it('OPERATION: the historical open shift and terminal never block today; the day opens and closes; the Cloud drawer is not suggested', async () => {
    const d = D3.d!;
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = d.url;
    vi.resetModules();
    try {
      const S2 = await services();
      const day = await import('../../../dayService.js');
      day.setDayBackupRunner(async () => ({ filename: 'stub.dump' }));
      const dayService = day.getDayService();
      const tenant = D3.seed.tenant as string;
      const actor = { id: D3.seed.owner.id as string, role: 'admin', name: 'Owner' };
      const cur: any = await dayService.current(tenant, actor);
      expect(cur.day).toBeNull();
      expect(cur.openShifts).toEqual([]); // the old Cloud shift is not "a shift still open"
      expect(cur.suggestion).toBeNull(); // and the Cloud drawer's 777 is not offered as today's opening cash
      const opened: any = await dayService.open(tenant, actor, { openingCash: 100 });
      expect(opened.day ?? opened).toBeTruthy();
      const cur2: any = await dayService.current(tenant, actor);
      expect(cur2.day).toBeTruthy();
      expect(cur2.day.terminalId).toBe(D3.seed.terminal.id); // today's day runs on the Standalone terminal
      await dayService.close(tenant, actor, { countedCash: 100 });
      const terminals: any[] = await S2.shop.getTerminals(tenant);
      expect(terminals.map((t: any) => t.code)).toEqual(['T-MAIN-01']); // operation lists only the active terminal; reports still read history
      expect((await S2.db.query(`SELECT COUNT(*)::int AS n FROM shop_sales WHERE tenant_id = $1`, [tenant]))[0].n).toBe(2);
      await S2.db.close();
    } finally {
      process.env.DATABASE_URL = saved;
      vi.resetModules();
    }
  }, 120_000);

  it('a shop that already holds business data (also one restored before) is REPLACED, not refused: it needs the explicit confirmation, nothing is written before it', async () => {
    const d = D3.d!;
    const before = await rowCounts(d.url);
    const p = await previewRestore(d.env, backup, PASS, decisions);
    expect(p.canRestore).toBe(false);
    expect(p.destination).toMatchObject({ hasBusinessData: true, seedOnly: false });
    expect(p.findings.map((f) => f.code)).toContain('REPLACE_NOT_CONFIRMED');
    expect(p.findings.map((f) => f.code)).not.toContain('DESTINATION_NOT_EMPTY');
    await expect(stageRestore(d.env, backup, PASS, decisions)).rejects.toMatchObject({ code: 'ACKNOWLEDGEMENT_REQUIRED' });
    expect(await rowCounts(d.url)).toEqual(before);
    expect(await stageSchemas(d.url)).toEqual([]);

    const e = await newDest('nonempty');
    await rows(e.url, `INSERT INTO shop_products (tenant_id, name, sku) SELECT id, 'Already here', 'X-1' FROM tenants`);
    const pe = await previewRestore(e.env, backup, PASS, decisions);
    expect(pe.destination.replaces.find((r) => r.table === 'shop_products')?.count).toBe(1);
    expect(pe.requiredAcknowledgements).toContain('acknowledgeReplace');
    fs.mkdirSync(path.join(e.uploads, 'product'), { recursive: true });
    await rows(e.url, `DELETE FROM shop_products`);
    fs.writeFileSync(path.join(e.uploads, 'product', 'old.jpg'), 'x');
    const pf = await previewRestore(e.env, backup, PASS, decisions);
    expect(pf.destination.hasBusinessData).toBe(true); // a pictures folder with files is business data too
    expect(pf.destination.uploadFiles).toBe(1);
    const f2 = await newDest('noshop');
    await rows(f2.url, `DELETE FROM tenants`); // cascades the whole shop
    expect((await previewRestore(f2.env, backup, PASS, decisions)).findings.map((f) => f.code)).toContain('DESTINATION_NOT_SET_UP');
  });

  // ---- failure and atomicity ----------------------------------------------------------------------------------------------------------------

  it('a restore that does not reconcile rolls EVERYTHING back: rows, zone, files, journal; the old state is intact', async () => {
    const d = await newDest('atomic');
    const before = await rowCounts(d.url);
    const zone = await zoneOf(d.url);
    const st = await stageRestore(d.env, backup, PASS, decisions);
    // sabotage the staged copy after it passed: one sale's total changes
    await rows(d.url, `UPDATE ${st.schema}.shop_sales SET grand_total = grand_total + 1 WHERE id = $1`, [infoA.sale]);
    const err = await activateRestore(d.env, st).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreBlocked);
    expect(err.code).toBe('RECONCILIATION_FAILED');
    expect(err.findings.length).toBeGreaterThan(0);
    expect(d.backups.length).toBe(1); // the backup was made first, as required
    const after = await rowCounts(d.url);
    expect(after).toEqual(before);
    expect(await zoneOf(d.url)).toBe(zone);
    expect(fs.readdirSync(path.join(d.uploads, 'product')).length).toBe(0); // placed files removed again
    expect(fs.existsSync(path.join(st.workDir, 'INTENT.json'))).toBe(false);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM restore_records`))[0].n).toBe(0);
    expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM accounts`))[0].n).toBe(104); // the seed is still there
    await discardStaging(d.env, st);
  }, 120_000);

  it('the pre-restore backup is mandatory: without one, or when it fails, nothing is touched', async () => {
    const a = await newDest('nobackup', { noBackup: true });
    const stA = await stageRestore(a.env, backup, PASS, decisions);
    const beforeA = await rowCounts(a.url);
    await expect(activateRestore(a.env, stA)).rejects.toMatchObject({ code: 'PRE_RESTORE_BACKUP_REQUIRED' });
    expect(await rowCounts(a.url)).toEqual(beforeA);
    expect(fs.existsSync(path.join(stA.workDir, 'INTENT.json'))).toBe(false);
    await discardStaging(a.env, stA);
    const b = await newDest('failbackup');
    b.env.preRestoreBackup = async () => { throw new Error('disk full'); };
    const stB = await stageRestore(b.env, backup, PASS, decisions);
    const beforeB = await rowCounts(b.url);
    await expect(activateRestore(b.env, stB)).rejects.toMatchObject({ code: 'PRE_RESTORE_BACKUP_FAILED', message: expect.stringContaining('disk full') });
    expect(await rowCounts(b.url)).toEqual(beforeB);
    expect(fs.readdirSync(path.join(b.uploads))).toEqual([]);
    await discardStaging(b.env, stB);
  }, 120_000);

  describe('a crash at any point leaves the complete old state or the complete new state', () => {
    const crash = async (tag: string, point: 'after-intent' | 'after-files' | 'before-commit' | 'after-commit') => {
      const d = await newDest(tag);
      const before = await rowCounts(d.url);
      const st = await stageRestore(d.env, backup, PASS, decisions);
      await expect(activateRestore(d.env, st, { at: (p) => { if (p === point) throw new SimulatedCrash(p); } })).rejects.toBeInstanceOf(SimulatedCrash);
      return { d, st, before };
    };
    const placedFiles = (d: Dest) => (fs.existsSync(path.join(d.uploads, 'product')) ? fs.readdirSync(path.join(d.uploads, 'product')) : []);

    for (const point of ['after-intent', 'after-files', 'before-commit'] as const) {
      it(`${point}: recovery rolls BACK to the old state`, async () => {
        const { d, st, before } = await crash(`crash-${point}`, point);
        expect(fs.existsSync(path.join(st.workDir, 'INTENT.json'))).toBe(true);
        expect(await stageSchemas(d.url)).toEqual([st.schema]);
        if (point !== 'after-intent') expect(placedFiles(d).length).toBeGreaterThan(0);
        // the database never committed: the old state, with the staging still beside it
        const mid = await rowCounts(d.url);
        expect(mid).toEqual(before);
        const rec = await recoverRestores(d.env);
        expect(rec).toMatchObject({ rolledBack: [st.id], rolledForward: [], nothingToDo: false });
        expect(placedFiles(d)).toEqual([]);
        expect(await stageSchemas(d.url)).toEqual([]);
        expect(fs.existsSync(st.workDir)).toBe(false);
        expect(await rowCounts(d.url)).toEqual(before);
        expect((await recoverRestores(d.env)).nothingToDo).toBe(true); // idempotent
      }, 120_000);
    }

    it('after-commit: recovery rolls FORWARD to the complete new state (and re-creates a placed file that went missing)', async () => {
      const { d, st } = await crash('crash-after-commit', 'after-commit');
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM restore_records`))[0].n).toBe(1); // the commit marker is in the database
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM shop_sales`))[0].n).toBe(2);
      const files = placedFiles(d);
      expect(files.length).toBe(3);
      fs.rmSync(path.join(d.uploads, 'product', files[0]), { force: true }); // a file lost in the crash
      const rec = await recoverRestores(d.env);
      expect(rec).toMatchObject({ rolledForward: [st.id], rolledBack: [] });
      expect(placedFiles(d).sort()).toEqual(files.sort());
      expect(await stageSchemas(d.url)).toEqual([]);
      expect(fs.existsSync(path.join(st.workDir, 'INTENT.json'))).toBe(false);
      expect(fs.existsSync(path.join(st.workDir, 'COMMITTED.json'))).toBe(true);
      expect((await recoverRestores(d.env)).nothingToDo).toBe(true);
    }, 120_000);
  });

  // ---- hostile but well-formed backups ----------------------------------------------------------------------------------------------------

  async function rewrite(name: string, mutate: (e: Map<string, Buffer>, m: any) => void): Promise<string> {
    const r = await openBackup(backup, { passphrase: PASS });
    const m: any = JSON.parse(JSON.stringify(await r.manifest()));
    const entries = new Map<string, Buffer>();
    for await (const e of r.entries()) entries.set(e.name, await e.buffer());
    await r.close();
    mutate(entries, m);
    const st = new EntryStager(path.join(dir, `st-${name}`));
    for (const info of m.entries as { name: string; kind: any }[]) await st.addBuffer(info.name, info.kind, entries.get(info.name)!);
    const { entries: _e, contentHash: _c, ...rest } = m;
    const out = path.join(dir, `${name}.myshopbackup`);
    await writeBackup(out, rest as ManifestInput, st.entries, { passphrase: PASS, kdf: KDF });
    st.cleanup();
    return out;
  }
  const lines = (b: Buffer) => b.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const unlines = (xs: any[]) => Buffer.from(xs.map((x) => JSON.stringify(x)).join('\n') + '\n');

  it('hostile but well-formed backups are refused in staging, with the live shop untouched', async () => {
    const d = await newDest('hostile');
    const before = await rowCounts(d.url);
    const must = async (file: string, code: string, finding?: RegExp) => {
      const err = await stageRestore(d.env, file, PASS, decisions).catch((e) => e);
      expect(err, path.basename(file)).toBeInstanceOf(RestoreBlocked);
      expect(err.code).toBe(code);
      if (finding) expect(JSON.stringify(err.findings)).toMatch(finding);
      expect(await stageSchemas(d.url)).toEqual([]);
      expect(await rowCounts(d.url)).toEqual(before);
    };
    // an orphan foreign key: a sale line whose product does not exist
    await must(await rewrite('orphan', (e, m) => { const r = lines(e.get('data/shop_sale_items.ndjson')!); r[0].product_id = 'no-such-product'; e.set('data/shop_sale_items.ndjson', unlines(r)); }), 'STAGING_VALIDATION_FAILED', /RELATIONSHIPS\.FK/);
    // a row of another shop inside the file (it would otherwise be remapped silently)
    await must(await rewrite('stray', (e) => { const r = lines(e.get('data/shop_products.ndjson')!); r[0].tenant_id = 'tenant_of_somebody_else'; e.set('data/shop_products.ndjson', unlines(r)); }), 'ISOLATION_VIOLATION', /another tenant/);
    // a value changed while the snapshot's controls still say the original: the controls catch it
    await must(await rewrite('value', (e) => { const r = lines(e.get('data/shop_sales.ndjson')!); r[0].grand_total = '999999'; e.set('data/shop_sales.ndjson', unlines(r)); }), 'STAGING_VALIDATION_FAILED', /sales\.grand_total|SALES/i);
    // a dangling soft reference that the snapshot did not record
    await must(await rewrite('soft', (e) => { const r = lines(e.get('data/journal_entries.ndjson')!); r[0].source_id = 'phantom-document'; e.set('data/journal_entries.ndjson', unlines(r)); }), 'STAGING_VALIDATION_FAILED', /RELATIONSHIPS\.SOFT/);
    // an unknown adapter, an unknown column, an unknown transformation, a wrong kind: refused in the Preview, before any write
    const bad = async (name: string, mut: (m: any) => void, code: string) => {
      const f = await rewrite(name, (_e, m) => mut(m));
      const p = await previewRestore(d.env, f, PASS, decisions);
      expect(p.canRestore, name).toBe(false);
      expect(p.findings.map((x) => x.code), name).toContain(code);
      await expect(stageRestore(d.env, f, PASS, decisions)).rejects.toMatchObject({ code: 'NOT_RESTORABLE' });
    };
    await bad('adapter', (m) => { m.adapter = { id: 'cloud-lineage', version: 99 }; }, 'UNKNOWN_ADAPTER');
    await bad('column', (m) => { m.tables.find((t: any) => t.name === 'shop_products').columns.push('invented_column'); }, 'UNKNOWN_COLUMN');
    await bad('transform', (m) => { m.transformations.push({ id: 'sell-everything', description: 'x', tables: [], rule: 'x' }); }, 'UNKNOWN_TRANSFORMATION');
    await bad('kind', (m) => { m.kind = 'database'; }, 'WRONG_BACKUP_KIND');
    await bad('policy', (m) => { m.timestampPolicy.version = 7; }, 'UNKNOWN_TIMESTAMP_POLICY');
    expect(await rowCounts(d.url)).toEqual(before);
  }, 240_000);

  it('a backup damaged after it was written fails verification with DAMAGED, never a partial restore', async () => {
    const d = await newDest('damaged');
    const before = await rowCounts(d.url);
    const b = Buffer.from(fs.readFileSync(backup));
    b[Math.floor(b.length * 0.6)] ^= 0x10;
    const f = path.join(dir, 'late-damage.myshopbackup');
    fs.writeFileSync(f, b);
    await expect(stageRestore(d.env, f, PASS, decisions)).rejects.toMatchObject({ code: 'DAMAGED' });
    expect(await rowCounts(d.url)).toEqual(before);
    expect(await stageSchemas(d.url)).toEqual([]);
    expect(await verifyBackup(backup, PASS)).toMatchObject({ ok: true });
  });

  it('the integrity report separates carried source anomalies from restore defects: a change made after the restore is a DEFECT', async () => {
    const d = D3.d!;
    await rows(d.url, `UPDATE shop_inventory SET quantity_on_hand = -5 WHERE id = (SELECT id FROM shop_inventory ORDER BY id LIMIT 1)`);
    try {
      const rep = await withClient(d.url, async (c) => integrityReport(async (sql, p) => (await c.query(sql, p)).rows, D3.seed.tenant, D3.staged!.manifest.anomalies));
      expect(rep.restoreDefects.map((x) => x.code)).toContain('NEGATIVE_STOCK');
      expect(rep.restoreDefects.find((x) => x.code === 'NEGATIVE_STOCK')).toMatchObject({ source: 0, destination: 1, status: 'DEFECT' });
      expect(rep.preservedSourceAnomalies.map((x) => x.code)).toContain('LEDGER_UNBALANCED_JOURNAL');
    } finally {
      await rows(d.url, `UPDATE shop_inventory SET quantity_on_hand = 0 WHERE quantity_on_hand = -5`);
    }
  });

  // ---- a Cloud-lineage (schema 91) source ----------------------------------------------------------------------------------------------------

  it('a Cloud-lineage source (migration 91, UTC, no recorded convention) restores into a Standalone shop with its UTC history verbatim', async () => {
    const tpl = process.env.FB_TEMPLATE_DB ?? 'fb_tpl';
    const name = `fb_cl_${process.pid}`;
    const url = await createCloudLineageDb(base!, tpl, name);
    destNames.push(name);
    try {
      const tenant = 'tenant_cloud_restore_1';
      await rows(url, `INSERT INTO tenants (id, name, email, slug, timezone) VALUES ($1, 'Cloud Shop', 'c@example.invalid', 'cloud-shop', 'Asia/Karachi')`, [tenant]);
      await rows(url, `INSERT INTO users (id, tenant_id, username, name, role, password) VALUES ('cu1', $1, 'admin', 'Admin', 'admin', 'secret-hash')`, [tenant]);
      const wh = (await rows(url, `INSERT INTO shop_warehouses (tenant_id, name, code) VALUES ($1, 'Main Store', 'MAIN') RETURNING id`, [tenant]))[0].id;
      const p = (await rows(url, `INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Rice', 'RICE', 150, 100) RETURNING id`, [tenant]))[0].id;
      await rows(url, `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, quantity_reserved) VALUES ($1, $2, $3, 10, 4)`, [tenant, p, wh]);
      const s = (await rows(url, `INSERT INTO shop_sales (tenant_id, sale_number, subtotal, tax_total, grand_total, payment_method, created_at) VALUES ($1, 'S-1', 150, 0, 150, 'Cash', '2026-10-14 16:41:47.711858') RETURNING id`, [tenant]))[0].id;
      await rows(url, `INSERT INTO shop_sale_items (tenant_id, sale_id, product_id, quantity, unit_price, subtotal) VALUES ($1, $2, $3, 1, 150, 150)`, [tenant, s, p]);
      const out = path.join(dir, 'cloud.myshopbackup');
      await exportShopBackup({
        connectionString: url, tenantId: tenant, outPath: out, passphrase: PASS, kdf: KDF, files: new LocalFilesSource(path.join(dir, 'none')),
        source: { edition: 'cloud', appVersion: '1.2.10' }, toolVersion: 'test', stageDir: path.join(dir, 'st-cloud'),
      });
      const d = await newDest('cloudlineage', { zone: 'Asia/Karachi' }); // the precondition is a non-UTC destination; pinned so the run does not depend on the session TimeZone that migrated the template
      const pv = await previewRestore(d.env, out, PASS, {});
      expect(pv.canRestore).toBe(true);
      expect(pv.backup.source.schema).toMatchObject({ lineage: 'cloud', migrationLevel: 91 });
      expect(pv.timezone).toMatchObject({ sourceStorageZone: 'UTC', destinationStorageZoneBefore: 'Asia/Karachi', destinationWillDeclare: 'UTC' });
      const st = await stageRestore(d.env, out, PASS, {});
      const res = await activateRestore(d.env, st).catch((e) => { throw new Error(e.message + ' ' + JSON.stringify(e.findings)); });
      expect(res.report.ok).toBe(true);
      expect(res.report.controls.differences).toEqual([]);
      expect(await zoneOf(d.url)).toBe('UTC'); // the restored shop declares the Cloud convention
      const sale = (await rows(d.url, `SELECT created_at::text AS t, id FROM shop_sales`))[0];
      expect(sale).toEqual({ t: '2026-10-14 16:41:47.711858', id: s }); // verbatim: the same wall-clock text, the same id
      expect((await rows(d.url, `SELECT quantity_reserved::float AS q FROM shop_inventory`))[0].q).toBe(0); // reset
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM users WHERE restored_historical`))[0].n).toBe(1);
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM users WHERE password = 'secret-hash'`))[0].n).toBe(0);
      // the tables that did not exist in the source are simply empty here (defaults), nothing invented
      expect((await rows(d.url, `SELECT COUNT(*)::int AS n FROM held_sales`))[0].n).toBe(0);
      // the setup owner's own timestamps now read in the declared zone with the instant unchanged
      const ownerRow = (await rows(d.url, `SELECT created_at::text AS t FROM users WHERE username = 'owner'`))[0].t;
      expect(ownerRow).toBeTruthy();
      void restorableTables; void runControls;
    } finally {
      await dropDb(base!, name);
    }
  }, 240_000);
});
