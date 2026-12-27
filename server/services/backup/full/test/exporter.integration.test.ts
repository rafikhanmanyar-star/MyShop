/**
 * FB-2 acceptance (decision D10): a backup of tenant A contains zero tenant-B rows and zero tenant-B files, even though the two
 * shops hold deliberately similar data (same SKU codes, names, barcodes, phone numbers, invoice numbers, file names, ids that
 * differ by one character); and a record of A that points across the boundary fails the export before anything is written.
 * Real PostgreSQL (the shared throwaway database, with other shops' leftovers around as noise).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, services, type Shop } from '../../../corrections/test/kit.js';
import { sellLines, terminal } from '../../../corrections/test/saleKit.js';
import { openBackup, verifyBackup } from '../container.js';
import { buildOwnershipGraph } from '../ownershipGen.js';
import { runControls } from '../controls.js';
import { ExportBlocked, exportShopBackup } from '../exporter.js';
import { LocalFilesSource } from '../files.js';
import { OWNERSHIP, restorableTables } from '../ownership.js';
import { selectAdapter, defaultGuardSql } from '../adapters.js';

const url = process.env.TEST_DATABASE_URL;
const PASS = 'a long test passphrase for the exporter';
const KDF = { m: 65536, t: 2 };

const jpeg = (seed: number, n = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, seed), Buffer.from([0xff, 0xd9])]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('payload'), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);

describe.skipIf(!url)('FB-2: tenant-scoped export, isolation and closure (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb2-'));
  const uploads = path.join(dir, 'uploads');
  const shops: Shop[] = [];
  let A: Shop;
  let B: Shop;
  const info: Record<string, { sale: string; bill: string; contact: string; branch: string; user: string; journal: string; movement: string; barcode: string }> = {};

  async function buildShop(tag: 'a' | 'b') {
    const s = await createShop(S.db, `fbiso-${tag}`);
    shops.push(s);
    const t = s.tenantId;
    await S.db.query(`UPDATE tenants SET name = 'Same Shop', company_name = 'Same Traders', slug = $2, timezone = 'Asia/Karachi', phone = '0300-1112223', logo_url = '/uploads/product/logo.png' WHERE id = $1`, [t, `same-shop-${tag}`]);
    await S.db.query(`UPDATE contacts SET contact_no = '0300-5556667', name = 'Ahmed Khan' WHERE id = $1`, [s.customerId]);
    const mk = async (sku: string, name: string, image: string | null, barcode: string | null) =>
      (await S.db.query(`INSERT INTO shop_products (tenant_id, name, sku, barcode, retail_price, cost_price, image_url) VALUES ($1, $2, $3, $4, 150, 100, $5) RETURNING id`, [t, name, sku, barcode, image]))[0].id as string;
    const rice = await mk('RICE-5KG', 'Basmati Rice 5kg', '/uploads/product/rice.jpg', '8961601234567'); // identical in A and B
    const only = await mk(`ONLY-${tag.toUpperCase()}`, `ZZ-${tag.toUpperCase()}-ONLY-PRODUCT`, `/uploads/product/only-${tag}.png`, null);
    const abs = await mk('ABS-1', 'Absolute address picture', 'https://old-shop.example.onrender.com/uploads/product/abs.jpg', null);
    const missing = await mk('MISSING-1', 'Picture that is gone', `/uploads/product/gone-${tag}.jpg`, null);
    const cut = await mk('CUT-1', 'Cut-off picture', `/uploads/product/cut-${tag}.jpg`, null);
    const odd = await mk('ODD-1', 'Not a picture', `/uploads/product/notes-${tag}.txt`, null);
    const foreign = await mk('FEEDBACK-1', 'Wrong folder', '/uploads/feedback/x.jpg', null);
    await purchase(S.procurement, s, [{ productId: rice, qty: 10, cost: 100 }, { productId: only, qty: 5, cost: 50 }], { paid: 'Paid' });
    const tm = await terminal(S.db, s);
    const shift = await S.shifts.startShift(t, s.cashier, tm, 0);
    const sale = await sellLines(S.shop, s, [[rice, 1, 150]], { shiftId: shift.id, terminalId: tm });
    await sellLines(S.shop, s, [[only, 1, 90]], { shiftId: shift.id, terminalId: tm });
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, order_id) VALUES ($1, $2, 'debit', 150, $3)`, [t, s.customerId, sale]);
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount) VALUES ($1, $2, 'credit', 50)`, [t, s.customerId]);
    await S.db.query(`INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number) VALUES ($1, $2, '1000')`, [t, s.customerId]);
    const expAcc = await S.accounting.getOrCreateAccountByCode(t, '51001', 'Rent', 'Expense');
    const cat = (await S.db.query(`INSERT INTO expense_categories (tenant_id, name, account_id) VALUES ($1, 'Rent', $2) RETURNING id`, [t, expAcc]))[0].id;
    await S.db.query(`INSERT INTO expenses (tenant_id, category_id, amount, expense_date, account_id, description) VALUES ($1, $2, 1000, '2026-10-01', $3, 'Rent')`, [t, cat, expAcc]);
    const row = async (sql: string, p: any[] = [t]) => (await S.db.query(sql, p))[0];
    info[tag] = {
      sale,
      bill: (await row(`SELECT id FROM purchase_bills WHERE tenant_id = $1 LIMIT 1`)).id,
      contact: s.customerId,
      branch: (await row(`SELECT id FROM shop_branches WHERE tenant_id = $1 LIMIT 1`)).id,
      user: s.owner,
      journal: (await row(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_module = 'POS' LIMIT 1`)).id,
      movement: (await row(`SELECT id FROM shop_inventory_movements WHERE tenant_id = $1 AND type = 'Sale' LIMIT 1`)).id,
      barcode: '8961601234567',
    };
    return s;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    A = await buildShop('a');
    B = await buildShop('b');
    fs.mkdirSync(path.join(uploads, 'product'), { recursive: true });
    const put = (n: string, b: Buffer) => fs.writeFileSync(path.join(uploads, 'product', n), b);
    put('rice.jpg', jpeg(1)); put('logo.png', png()); put('only-a.png', png()); put('only-b.png', Buffer.concat([png(), Buffer.from('b-only')]));
    put('abs.jpg', jpeg(3)); put('cut-a.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)])); put('cut-b.jpg', jpeg(9));
    put('notes-a.txt', Buffer.from('just text')); put('notes-b.txt', Buffer.from('just text')); put('gone-b.jpg', jpeg(11));
    put('b-secret-only.jpg', jpeg(13)); // a file nobody of A references: must never be touched
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const exportTenant = (t: string, name: string, extra: Partial<Parameters<typeof exportShopBackup>[0]> = {}) =>
    exportShopBackup({
      connectionString: url!, tenantId: t, outPath: path.join(dir, `${name}.myshopbackup`), passphrase: PASS, kdf: KDF, files: new LocalFilesSource(uploads),
      source: { edition: 'simple', appVersion: 'test' }, toolVersion: 'test', stageDir: path.join(dir, `stage-${name}`), ...extra,
    });

  async function readAll(file: string) {
    const r = await openBackup(file, { passphrase: PASS });
    const manifest = await r.manifest();
    const entries = new Map<string, Buffer>();
    for await (const e of r.entries()) entries.set(e.name, await e.buffer());
    await r.close();
    return { manifest, entries };
  }
  const rowsOf = (entries: Map<string, Buffer>, table: string): any[] => (entries.get(`data/${table}.ndjson`)?.toString('utf8') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('A\'s backup contains zero B rows, zero B ids, zero B-only strings and zero B files; every row is A\'s', async () => {
    const r = await exportTenant(A.tenantId, 'a');
    const { manifest, entries } = await readAll(r.outPath);
    expect(manifest.source.shop.id).toBe(A.tenantId);

    // every id of B (all carried tables) and B's unique strings
    const bIds = new Set<string>([B.tenantId]);
    for (const t of restorableTables()) {
      if (t === 'tenants') continue;
      const g = OWNERSHIP.tables[t];
      if (g.pk.length === 1 && g.pk[0] === 'id' && g.link === 'tenant') for (const x of await S.db.query(`SELECT id FROM ${t} WHERE tenant_id = $1`, [B.tenantId])) bIds.add(String(x.id));
    }
    expect(bIds.size).toBeGreaterThan(40);
    const bOnly = ['ZZ-B-ONLY-PRODUCT', 'only-b.png', 'b-secret-only.jpg', 'same-shop-b', 'gone-b.jpg', 'cut-b.jpg', 'notes-b.txt'];
    const aIds = new Set<string>();
    let rowsChecked = 0;
    for (const t of restorableTables()) {
      for (const row of rowsOf(entries, t)) {
        rowsChecked += 1;
        if (t !== 'tenants' && 'tenant_id' in row) expect(row.tenant_id, `${t} row ${row.id}`).toBe(A.tenantId);
        if (row.id) aIds.add(String(row.id));
        for (const v of Object.values(row)) {
          if (typeof v !== 'string') continue;
          expect(bIds.has(v), `${t}: B id ${v}`).toBe(false);
          for (const w of bOnly) expect(v.includes(w), `${t}: "${w}" in a value`).toBe(false);
        }
      }
    }
    expect(rowsChecked).toBe(r.stats.rows);
    expect(rowsChecked).toBeGreaterThan(60);
    // no B string anywhere in any entry (rows, schema, files index, controls, manifest text)
    for (const [name, buf] of entries) {
      const txt = buf.toString('latin1');
      for (const w of [...bOnly, ...bIds].filter((x) => x.length > 8)) expect(txt.includes(w), `${name} contains "${w}"`).toBe(false);
    }
    // files: the shared picture once, A's own, never B's; owners are A rows only
    const index = (entries.get('files.ndjson')!.toString('utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const byPath = new Map(index.map((f: any) => [f.logicalPath, f]));
    const rice = byPath.get('/uploads/product/rice.jpg') as any;
    expect(rice.status).toBe('included');
    expect(rice.owners.length).toBe(1);
    for (const f of index) for (const o of f.owners) expect(aIds.has(o.rowId) || o.rowId === A.tenantId || o.table === 'tenants', `owner ${o.table}:${o.rowId}`).toBe(true);
    expect(index.some((f: any) => /only-b|b-secret|gone-b|cut-b|notes-b/.test(f.logicalPath))).toBe(false);
    const fileEntries = [...entries.keys()].filter((n) => n.startsWith('files/'));
    const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    const bFileHashes = ['only-b.png', 'b-secret-only.jpg'].map((n) => sha(fs.readFileSync(path.join(uploads, 'product', n))));
    for (const h of bFileHashes) expect(fileEntries.some((n) => n.includes(h))).toBe(false);
    // and the whole thing verifies
    expect((await verifyBackup(r.outPath, PASS)).ok).toBe(true);
  });

  it('the export set equals A\'s rows in the database, table by table, and the stored controls equal a fresh measurement', async () => {
    const { manifest, entries } = await readAll(path.join(dir, 'a.myshopbackup'));
    for (const t of manifest.tables) {
      const g = OWNERSHIP.tables[t.name];
      if (g.link !== 'tenant') continue;
      const n = (await S.db.query(`SELECT COUNT(*)::int AS n FROM ${t.name} WHERE tenant_id = $1`, [A.tenantId]))[0].n;
      expect(t.rows, t.name).toBe(n);
    }
    const doc = JSON.parse(entries.get('controls.json')!.toString('utf8'));
    expect(manifest.controls!.sha256).toBe(crypto.createHash('sha256').update(entries.get('controls.json')!).digest('hex'));
    const fresh = await runControls(async (sql, p) => S.db.query(sql, p), { tenantId: A.tenantId, storageZone: doc.storageZone, businessZone: doc.businessZone });
    const want = new Map(doc.controls.map((c: any) => [c.key, c.value]));
    for (const c of fresh) expect(c.value, c.key).toBe(want.get(c.key));
    expect(doc.controls.find((c: any) => c.key === 'rows.shop_sales').value).toBe('2');
  });

  it('files: shared, own, absolute address, missing, cut-off, unknown type, wrong folder: each recorded, nothing guessed', async () => {
    const { entries } = await readAll(path.join(dir, 'a.myshopbackup'));
    const idx = new Map(entries.get('files.ndjson')!.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((f: any) => [f.logicalPath, f]));
    expect(idx.get('/uploads/product/only-a.png')).toMatchObject({ status: 'included', ext: 'png', mediaType: 'image/png' });
    expect(idx.get('/uploads/product/abs.jpg')).toMatchObject({ status: 'included', ext: 'jpg', originalHosts: ['old-shop.example.onrender.com'] }); // the absolute address is evidence only
    expect(idx.get('/uploads/product/gone-a.jpg')).toMatchObject({ status: 'missing' });
    expect(idx.get('/uploads/product/cut-a.jpg')).toMatchObject({ status: 'corrupt' });
    expect(idx.get('/uploads/product/notes-a.txt')).toMatchObject({ status: 'rejected' });
    expect([...idx.values()].find((f: any) => f.status === 'rejected' && f.logicalPath === '/uploads/feedback/x.jpg')).toMatchObject({ reason: expect.stringMatching(/not a shop-owned upload folder/) });
    const logo = idx.get('/uploads/product/logo.png') as any;
    expect(logo.owners.map((o: any) => o.table).sort()).toEqual(['tenants']);
    // the carried rows keep the SOURCE reference text; no Cloud address is a storage location in the file index
    const text = entries.get('files.ndjson')!.toString('utf8');
    expect(text).not.toMatch(/"entry":"https?:/);
    for (const f of idx.values() as any) if (f.status === 'included') {
      expect(f.entry).toBe(`files/${f.sha256.slice(0, 2)}/${f.sha256}.${f.ext}`);
      expect(entries.get(f.entry)!.length).toBe(f.size);
      expect(crypto.createHash('sha256').update(entries.get(f.entry)!).digest('hex')).toBe(f.sha256);
    }
  });

  it('secrets never reach the file: password/PIN hashes, device token hashes, secret-looking settings keys', async () => {
    await S.db.query(`UPDATE tenants SET settings = $2::jsonb WHERE id = $1`, [A.tenantId, JSON.stringify({ keep: 1, twilio_auth_token: 'TOP-SECRET-VALUE', nested: { api_key: 'ANOTHER-SECRET', fine: true } })]);
    await S.db.query(`UPDATE shop_terminals SET device_token_hash = 'DEVICE-HASH-SECRET' WHERE tenant_id = $1`, [A.tenantId]);
    const r = await exportTenant(A.tenantId, 'a-secrets');
    const { manifest, entries } = await readAll(r.outPath);
    const users = rowsOf(entries, 'users');
    expect(users.length).toBe(4);
    for (const u of users) { expect('password' in u).toBe(false); expect('pin_hash' in u).toBe(false); }
    const tenantRow = rowsOf(entries, 'tenants')[0];
    expect(tenantRow.settings).toEqual({ keep: 1, nested: { fine: true } });
    for (const [name, buf] of entries) for (const secret of ['TOP-SECRET-VALUE', 'ANOTHER-SECRET', 'DEVICE-HASH-SECRET', '$2a$', '$2b$']) expect(buf.toString('latin1').includes(secret), `${name} has ${secret}`).toBe(false);
    expect(manifest.exclusions.columns.map((c) => `${c.table}.${c.column}`)).toEqual(expect.arrayContaining(['users.password', 'shop_terminals.device_token_hash', 'tenants.settings.twilio_auth_token', 'tenants.settings.nested.api_key', 'tenant_branding.home_promo_slides']));
    await S.db.query(`UPDATE tenants SET settings = NULL WHERE id = $1`, [A.tenantId]);
    await S.db.query(`UPDATE shop_terminals SET device_token_hash = NULL WHERE tenant_id = $1`, [A.tenantId]);
  });

  it('a backup that leaves the machine must be encrypted; a plain test export is allowed only when asked for', async () => {
    await expect(exportTenant(A.tenantId, 'noprompt', { passphrase: undefined })).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    const plain = await exportTenant(A.tenantId, 'plain', { passphrase: undefined, allowPlain: true });
    expect(plain.encrypted).toBe(false);
    await expect(exportTenant('x; DROP TABLE tenants', 'bad')).rejects.toMatchObject({ code: 'BAD_TENANT' });
    await expect(exportTenant('no-such-shop', 'none')).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
  });

  describe('poison: a record of A that points across the boundary', () => {
    const attempt = async (name: string) => {
      const out = path.join(dir, `${name}.myshopbackup`);
      const err = await exportTenant(A.tenantId, name).catch((e) => e);
      expect(fs.existsSync(out), 'no file is written').toBe(false);
      expect(fs.existsSync(`${out}.partial`), 'no partial file').toBe(false);
      return err as ExportBlocked;
    };
    const violation = (e: ExportBlocked, table: string, column: string) => {
      expect(e).toBeInstanceOf(ExportBlocked);
      expect(e.code).toBe('ISOLATION_VIOLATION');
      expect(e.findings.some((f) => f.code === 'ISOLATION_VIOLATION' && f.table === table && f.column === column), JSON.stringify(e.findings.map((f) => `${f.code}:${f.table}.${f.column}`))).toBe(true);
    };

    it('a foreign key (sale -> customer of B): the database accepts it, the export does not', async () => {
      await S.db.query(`UPDATE shop_sales SET customer_id = $2 WHERE id = $1`, [info.a.sale, info.b.contact]);
      try { violation(await attempt('p-fk'), 'shop_sales', 'customer_id'); }
      finally { await S.db.query(`UPDATE shop_sales SET customer_id = NULL WHERE id = $1`, [info.a.sale]); }
    });
    it('a soft reference (journal source -> sale of B)', async () => {
      await S.db.query(`UPDATE journal_entries SET source_id = $2 WHERE id = $1`, [info.a.journal, info.b.sale]);
      try { violation(await attempt('p-soft'), 'journal_entries', 'source_id'); }
      finally { await S.db.query(`UPDATE journal_entries SET source_id = $2 WHERE id = $1`, [info.a.journal, info.a.sale]); }
    });
    it('a polymorphic reference (stock movement -> purchase bill of B)', async () => {
      await S.db.query(`UPDATE shop_inventory_movements SET reference_id = $2 WHERE id = $1`, [info.a.movement, info.b.bill]);
      try { violation(await attempt('p-poly'), 'shop_inventory_movements', 'reference_id'); }
      finally { await S.db.query(`UPDATE shop_inventory_movements SET reference_id = $2 WHERE id = $1`, [info.a.movement, info.a.sale]); }
    });
    it('an indirect child (a user of A attached to a branch of B)', async () => {
      await S.db.query(`INSERT INTO users_branches (user_id, branch_id) VALUES ($1, $2)`, [info.a.user, info.b.branch]);
      try { violation(await attempt('p-indirect'), 'users_branches', 'branch_id'); }
      finally { await S.db.query(`DELETE FROM users_branches WHERE user_id = $1`, [info.a.user]); }
    });
    it('after every poison is repaired the export succeeds again (nothing was left behind)', async () => {
      const r = await exportTenant(A.tenantId, 'a-again');
      expect(r.stats.rows).toBeGreaterThan(60);
    });
  });

  it('a reference to a document that no longer exists is a documented source anomaly, never a failure and never a foreign row', async () => {
    await S.db.query(`UPDATE journal_entries SET source_id = 'deleted-document-1' WHERE id = $1`, [info.a.journal]);
    try {
      const r = await exportTenant(A.tenantId, 'a-dangling');
      const { manifest } = await readAll(r.outPath);
      const d = manifest.anomalies.find((x) => x.code === 'DANGLING_SOFT_REFERENCE' && (x.detail as any).column === 'journal_entries.source_id');
      expect(d?.count).toBe(1);
    } finally {
      await S.db.query(`UPDATE journal_entries SET source_id = $2 WHERE id = $1`, [info.a.journal, info.a.sale]);
    }
  });

  it('the ownership graph checked into the repository equals the one generated from the live schema (drift guard)', async () => {
    const live = await buildOwnershipGraph(async (sql, params) => S.db.query(sql, params));
    expect(live).toEqual(OWNERSHIP);
    // a table nobody classified fails generation
    await expect(buildOwnershipGraph(async (sql: string) => {
      if (/information_schema.tables/.test(sql)) return [{ table_name: 'a_brand_new_table' }];
      return [];
    })).rejects.toThrow(/classification drift/);
  });

  it('adapter selection: the Cloud lineage at 91 and the Standalone schema are understood; anything else is refused with a reason', () => {
    expect(selectAdapter('cloud', 91).adapter?.id).toBe('cloud-lineage');
    expect(selectAdapter('cloud', 92)).toMatchObject({ adapter: null, reason: expect.stringMatching(/newer than this MyShop understands/) });
    expect(selectAdapter('cloud', 90)).toMatchObject({ adapter: null, reason: expect.stringMatching(/older/) });
    expect(selectAdapter('standalone', OWNERSHIP.schemaLevel).adapter?.id).toBe('standalone-lineage');
    expect(selectAdapter('standalone', OWNERSHIP.schemaLevel + 1).adapter).toBeNull();
    expect(defaultGuardSql('t', 'c', 'true')).toEqual({ sql: expect.stringContaining('IS DISTINCT FROM (true)') });
    expect(defaultGuardSql('t', 'c', null)).toEqual({ sql: expect.stringContaining('IS NOT NULL') });
    expect(defaultGuardSql('t', 'c', 'now()')).toHaveProperty('error');
    expect(defaultGuardSql('t', 'c', "(SELECT 1)::int; DROP TABLE x")).toHaveProperty('error');
  });
});
