/**
 * Full Backup & Restore over HTTP (the routes the Settings screen uses), against a real app, a real database, the real pg_dump/pg_restore and
 * real files. The destination is a freshly set-up Standalone shop (the real first-run set-up), the source for the Cloud-style restore is a
 * realistic shop exported to an encrypted file.
 */
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dropShop, services, type Shop } from '../../../corrections/test/kit.js';
import { exportShopBackup } from '../exporter.js';
import { LocalFilesSource } from '../files.js';
import { dropDb } from './cloudShape.js';
import { cloneSeeded } from './seededTemplate.js';
import { buildShop, putFiles } from './shopFixture.js';

const base = process.env.TEST_DATABASE_URL;
const P_SOURCE = 'cloud-file passphrase 2026 one';
const P_LOCAL = 'standalone passphrase 2026 two';

describe.skipIf(!base)('Full Backup & Restore routes (real app, real database, real files)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fbroutes-'));
  const name = `fb_api_${process.pid}`;
  const saved = { ...process.env };
  const cwd = process.cwd();
  const logged: string[] = [];
  let sourceShop: Shop;
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let url = '';
  let api = '';
  let ownerToken = '';
  let accountantToken = '';
  let destUrl = '';
  let shopFile = '';

  const call = async (method: string, p: string, body?: unknown, token = ownerToken, raw?: Buffer) => {
    const r = await fetch(api + '/api/shop/data' + p, {
      method,
      headers: { ...(raw ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: json, text };
  };
  const job = async (start: { status: number; body: any }) => {
    expect([200, 202]).toContain(start.status);
    const id = start.body.id as string;
    for (let i = 0; i < 600; i++) {
      const r = await call('GET', `/full-backup/jobs/${id}`);
      expect(r.status).toBe(200);
      if (r.body.state !== 'running') return r.body;
      await new Promise((res) => setTimeout(res, 250));
    }
    throw new Error('the job did not finish');
  };
  const q = async (sql: string, p: unknown[] = []) => {
    const c = new pg.Client({ connectionString: destUrl });
    await c.connect();
    try { return (await c.query(sql, p)).rows; } finally { await c.end(); }
  };
  const login = async (username: string, password: string) => {
    const r = await fetch(api + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    expect(r.status).toBe(200);
    return (await r.json()).token as string;
  };

  beforeAll(async () => {
    // 1. the source: a realistic shop exported to an encrypted file (the Cloud-style backup)
    process.env.DATABASE_URL = base;
    S = await services();
    const built = await buildShop(S, 'rt', { collisions: true });
    sourceShop = built.shop;
    const srcUploads = path.join(root, 'src-uploads');
    putFiles(srcUploads, 'rt');
    shopFile = path.join(root, 'cloud.myshopbackup');
    await exportShopBackup({
      connectionString: base!, tenantId: sourceShop.tenantId, outPath: shopFile, passphrase: P_SOURCE, kdf: { m: 65536, t: 2 }, files: new LocalFilesSource(srcUploads),
      source: { edition: 'simple', appVersion: 'test' }, toolVersion: 'test', stageDir: path.join(root, 'stage'),
    });
    await S.db.close();

    // 2. the destination app: a freshly set-up Standalone shop behind the real HTTP app
    url = await cloneSeeded(base!, name);
    destUrl = url;
    fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
    process.chdir(root);
    Object.assign(process.env, { DATABASE_URL: url, MYSHOP_EDITION: 'simple', BACKUP_DIR: path.join(root, 'backups'), MYSHOP_APP_VERSION: '1.2.11' });
    process.env.JWT_SECRET = crypto.randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    vi.resetModules();
    for (const m of ['log', 'warn', 'error', 'info'] as const) {
      const orig = console[m].bind(console);
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); orig(...(a as [])); });
    }
    const { createApp } = await import('../../../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    await q(`INSERT INTO users (id, tenant_id, username, name, role, password, is_active) VALUES ('acct-1', $1, 'acct', 'Accountant', 'accountant', $2, true)`, [tenant, await bcrypt.hash('acct-pass-123', 4)]);
    ownerToken = await login('owner', 'owner-pass-123');
    accountantToken = await login('acct', 'acct-pass-123');
  }, 240_000);

  afterAll(async () => {
    server?.close();
    try { const d = await import('../../../databaseService.js'); await d.getDatabaseService().close(); } catch { /* not opened */ }
    process.chdir(cwd);
    vi.restoreAllMocks();
    // the source shop lives in the shared test database: remove it through a fresh module graph pointed there
    process.env.DATABASE_URL = base;
    vi.resetModules();
    S = await services();
    await dropShop(S.db, sourceShop).catch(() => undefined);
    await S.db.close().catch(() => undefined);
    await dropDb(base!, name);
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    vi.resetModules();
  }, 120_000);

  let localFile = '';
  const epoch = async () => (await (await fetch(api + '/api/health')).json()).dataEpoch as string;

  it('only the owner makes, checks and restores; the accountant may read the history', async () => {
    expect((await call('GET', '/full-backup/history', undefined, accountantToken)).status).toBe(200);
    for (const [m, p, b] of [['POST', '/full-backup/create', { passphrase: P_LOCAL }], ['POST', '/full-backup/verify', {}], ['POST', '/full-backup/preview', {}], ['POST', '/full-backup/restore', {}], ['POST', '/full-backup/upload', undefined], ['GET', '/full-backup/files/x.myshopbackup', undefined]] as const) {
      expect((await call(m, p, b, accountantToken)).status, `${m} ${p}`).toBe(403);
    }
    expect((await call('GET', '/full-backup/history', undefined, '')).status).toBe(401);
    expect((await call('POST', '/full-backup/create', {}, '')).status).toBe(401);
  });

  it('CREATE: a short passphrase is refused; a good one makes a verified, encrypted file with a record that holds nothing secret', async () => {
    expect((await call('POST', '/full-backup/create', { passphrase: 'short' })).body).toMatchObject({ code: 'PASSPHRASE_TOO_SHORT' });
    const start = await call('POST', '/full-backup/create', { passphrase: P_LOCAL });
    expect(start.status).toBe(202);
    // one long operation at a time
    const second = await call('POST', '/full-backup/create', { passphrase: P_LOCAL });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('BUSY');
    const done = await job(start);
    expect(done.state).toBe('done');
    expect(done.log.join(' ')).toMatch(/Checking the new file/);
    const info = done.result;
    expect(info).toMatchObject({ encrypted: true, files: 0 });
    localFile = info.filename;
    const hist = await call('GET', '/full-backup/history');
    expect(hist.body.backups.map((b: any) => b.filename)).toContain(localFile);
    const file = path.join(root, 'backups', 'full', localFile);
    expect(fs.readFileSync(file).subarray(0, 8).toString()).toBe('MYSHOPBK');
    expect(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(info.sha256);
    const record = fs.readFileSync(`${file}.json`, 'utf8');
    expect(record).not.toContain(P_LOCAL);
    // download = the same bytes
    const dl = await fetch(api + `/api/shop/data/full-backup/files/${localFile}`, { headers: { authorization: `Bearer ${ownerToken}` } });
    expect(dl.status).toBe(200);
    expect(crypto.createHash('sha256').update(Buffer.from(await dl.arrayBuffer())).digest('hex')).toBe(info.sha256);
    expect((await call('GET', '/full-backup/files/..%2F..%2Fsecret.myshopbackup')).status).toBeGreaterThanOrEqual(400);
  }, 180_000);

  it('VERIFY: wrong passphrase, missing passphrase, damage, not-a-backup and a newer format are all different answers', async () => {
    const ref = { kind: 'history', name: localFile };
    const ok = await job(await call('POST', '/full-backup/verify', { ref, passphrase: P_LOCAL }));
    expect(ok).toMatchObject({ state: 'done', result: { ok: true, kind: 'database', encrypted: true } });
    expect((await job(await call('POST', '/full-backup/verify', { ref, passphrase: 'a different passphrase' }))).error.code).toBe('INVALID_PASSPHRASE');
    expect((await job(await call('POST', '/full-backup/verify', { ref }))).error.code).toBe('PASSPHRASE_REQUIRED');
    const bytes = fs.readFileSync(path.join(root, 'backups', 'full', localFile));
    // not a backup: refused at upload, before anything else
    const junk = await call('POST', '/full-backup/upload', undefined, ownerToken, crypto.randomBytes(5000));
    expect(junk.status).toBe(422);
    expect(junk.body.code).toBe('NOT_A_BACKUP');
    // a newer format: refused at upload from the plain header, without a passphrase
    const newer = Buffer.from(bytes);
    newer.writeUInt16BE(9, 8);
    const nv = await call('POST', '/full-backup/upload', undefined, ownerToken, newer);
    expect(nv.status).toBe(422);
    expect(nv.body.code).toBe('UNSUPPORTED_VERSION');
    // damage in the middle of the body: the header is fine, the verification says DAMAGED
    const dmg = Buffer.from(bytes);
    dmg[Math.floor(dmg.length * 0.6)] ^= 0x10;
    const up = await call('POST', '/full-backup/upload', undefined, ownerToken, dmg);
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ encrypted: true, formatVersion: 1 });
    const bad = await job(await call('POST', '/full-backup/verify', { ref: { kind: 'upload', id: up.body.id }, passphrase: P_LOCAL }));
    expect(bad).toMatchObject({ state: 'failed', error: { code: 'DAMAGED' } });
    expect((await call('DELETE', `/full-backup/upload/${up.body.id}`)).status).toBe(200);
    expect((await call('POST', '/full-backup/verify', { ref: { kind: 'upload', id: up.body.id }, passphrase: P_LOCAL })).status).toBe(410);
    expect((await call('POST', '/full-backup/verify', { ref: { kind: 'history', name: '../x.myshopbackup' }, passphrase: P_LOCAL })).status).toBe(400);
  }, 180_000);

  it('RESTORE (this app\'s own backup): preview says it replaces everything; confirmation needs the owner password and the shop name; the data returns to the backup', async () => {
    const ref = { kind: 'history', name: localFile };
    const pv = (await call('POST', '/full-backup/preview', { ref, passphrase: P_LOCAL })).body;
    expect(pv).toMatchObject({ kind: 'database', canRestore: true, destination: { replacesCurrentData: true }, requiredAcknowledgements: ['acknowledgeReplace'] });
    expect(pv.source.shopName).toBeTruthy();
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Added after the backup', 'LATER-1', 10, 5)`, [tenant]);
    const shopName = (await q(`SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants`))[0].n;
    expect((await call('POST', '/full-backup/restore', { ref, passphrase: P_LOCAL, confirm: { password: 'wrong', shopName } })).body.code).toBe('BAD_PASSWORD');
    expect((await call('POST', '/full-backup/restore', { ref, passphrase: P_LOCAL, confirm: { password: 'owner-pass-123', shopName: 'not the name' } })).body.code).toBe('SHOP_NAME_MISMATCH');
    expect((await call('POST', '/full-backup/restore', { ref, passphrase: 'a different passphrase', confirm: { password: 'owner-pass-123', shopName } })).body.code).toBe('INVALID_PASSPHRASE');
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n).toBe(1); // nothing changed so far
    const done = await job(await call('POST', '/full-backup/restore', { ref, passphrase: P_LOCAL, confirm: { password: 'owner-pass-123', shopName } }));
    expect(done.state).toBe('done');
    expect(done.result).toMatchObject({ kind: 'database', reload: true });
    expect(done.result.preRestoreBackup).toMatch(/_pre-restore\.dump$/);
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n).toBe(0);
  }, 240_000);

  it('RESTORE (a Cloud shop): preview shows everything and asks for the user-name acknowledgement; restore reconciles exactly and is reported', async () => {
    // a fresh shop has the owner only: the accountant used above is removed first
    await q(`DELETE FROM users WHERE id = 'acct-1'`);
    const up = await call('POST', '/full-backup/upload', undefined, ownerToken, fs.readFileSync(shopFile));
    expect(up.status).toBe(201);
    const ref = { kind: 'upload', id: up.body.id };
    expect((await call('POST', '/full-backup/preview', { ref, passphrase: 'a different passphrase' })).body.code).toBe('INVALID_PASSPHRASE');
    const pv = (await call('POST', '/full-backup/preview', { ref, passphrase: P_SOURCE })).body;
    expect(pv).toMatchObject({ kind: 'shop', canRestore: false, requiredAcknowledgements: ['acknowledgeUserCollisions'], destination: { fresh: true } });
    expect(pv.blockers.map((b: any) => b.code)).toEqual(['USER_NAME_COLLISION']);
    expect(pv.users.find((u: any) => u.renamed)).toMatchObject({ username: 'owner', willBecome: 'owner~cloud' });
    // every figure the owner asked to see is present
    const labels = pv.figures.map((f: any) => f.label);
    for (const l of ['Items (SKUs)', 'Pictures found', 'Stock quantity on hand', 'Stock value', 'Batches', 'Stock movements', 'Customers', 'Suppliers', 'Sales invoices', 'Purchase bills', 'Customer payments received (Khata credits)', 'Supplier payments', 'Khata outstanding', 'Expenses', 'Journal entries', 'Ledger debits', 'Ledger credits', 'Shifts (kept as history)']) expect(labels, l).toContain(l);
    expect(pv.source).toMatchObject({ storageTimezone: 'Asia/Karachi', businessTimezone: 'Asia/Karachi' });
    expect(pv.source.createdAt).toBeTruthy();
    expect(pv.source.schema).toMatch(/standalone level \d+/);
    expect(pv.files.found).toBe(3);
    expect(pv.transformations.map((t: any) => t.id)).toEqual(expect.arrayContaining(['auth-reset', 'reservation-reset', 'historical-shifts', 'timestamps']));
    expect(pv.transformations.find((t: any) => t.id === 'auth-reset').title).toBe('Old user accounts become history');
    expect(pv.exclusions.some((x: any) => x.what === 'users.password')).toBe(true);
    expect(pv.sourceAnomalies.map((a: any) => a.code)).toEqual(expect.arrayContaining(['LEDGER_UNBALANCED_JOURNAL', 'STALE_RESERVATION', 'OPEN_SHIFT', 'NAME_WHITESPACE']));
    const decisions = { acknowledgeUserCollisions: true };
    const pv2 = (await call('POST', '/full-backup/preview', { ref, passphrase: P_SOURCE, decisions })).body;
    expect(pv2.canRestore).toBe(true);

    // the owner password is checked before anything starts; the accountant cannot restore
    expect((await call('POST', '/full-backup/restore', { ref, passphrase: P_SOURCE, decisions, confirm: { password: 'wrong' } })).body.code).toBe('BAD_PASSWORD');
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_sales'))[0].n).toBe(0);
    const epochBefore = await epoch();
    expect(epochBefore).toMatch(/^[0-9a-f-]{36}$/);
    expect(await epoch()).toBe(epochBefore); // stable while nothing is replaced
    const done = await job(await call('POST', '/full-backup/restore', { ref, passphrase: P_SOURCE, decisions, confirm: { password: 'owner-pass-123' } }));
    const epochAfterRestore = await epoch();
    expect(epochAfterRestore).not.toBe(epochBefore); // the shop's data was replaced: screens must resolve their saved context again
    expect(JSON.parse(fs.readFileSync(path.join(root, 'data-epoch.json'), 'utf8')).epoch).toBe(epochAfterRestore); // kept beside the data folder, not in the database
    expect(done.state).toBe('done');
    const r = done.result;
    expect(r).toMatchObject({ kind: 'shop', ok: true, reload: true });
    expect(r.summary.controlDifferences).toBe(0);
    expect(r.summary.controlsCompared).toBeGreaterThan(100);
    expect(r.summary.integrity.restoreDefects).toEqual([]);
    expect(r.summary.integrity.preservedSourceAnomalies.length).toBeGreaterThan(0);
    expect(r.summary.files).toMatchObject({ mismatches: [] });
    expect(r.preRestoreBackup).toMatch(/_pre-restore\.dump$/);
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_sales'))[0].n).toBe(2);
    expect(fs.existsSync(path.join(root, 'restore-incoming', `${up.body.id}.myshopbackup`))).toBe(false);
    // the maintenance screen is off again and the shop answers
    expect((await fetch(api + '/api/health')).status).toBe(200);
    expect((await call('GET', '/full-backup/history')).status).toBe(200);

    // history and report
    const hist = (await call('GET', '/full-backup/history')).body;
    expect(hist.restores).toHaveLength(1);
    expect(hist.restores[0]).toMatchObject({ restoreId: r.restoreId, ok: true });
    const rep = (await call('GET', `/full-backup/restores/${r.restoreId}/report`)).body;
    expect(rep).toMatchObject({ restoreId: r.restoreId, ok: true });
    expect((await call('GET', '/full-backup/restores/nope/report')).status).toBe(404);

    // the shop now holds a restored shop: restoring again REPLACES it, with the explicit confirmation, naming the shop, after a safety backup
    const up2 = await call('POST', '/full-backup/upload', undefined, ownerToken, fs.readFileSync(shopFile));
    const ref2 = { kind: 'upload', id: up2.body.id };
    const pv3 = (await call('POST', '/full-backup/preview', { ref: ref2, passphrase: P_SOURCE, decisions })).body;
    expect(pv3).toMatchObject({ canRestore: false, destination: { fresh: false, replacesCurrentData: true }, requiredAcknowledgements: expect.arrayContaining(['acknowledgeReplace']) });
    expect(pv3.blockers.map((b: any) => b.code)).toEqual(['REPLACE_NOT_CONFIRMED']);
    expect(pv3.destination.replaces.find((x: any) => x.label === 'Sales invoices')?.count).toBe(2);
    expect(pv3.figures.find((f: any) => f.label === 'Sales invoices')).toMatchObject({ value: 2, current: 2 });
    const pv4 = (await call('POST', '/full-backup/preview', { ref: ref2, passphrase: P_SOURCE, decisions: { ...decisions, acknowledgeReplace: true } })).body;
    expect(pv4.canRestore).toBe(true);
    const shopName = (await q('SELECT name FROM tenants'))[0].name;
    const again = { ref: ref2, passphrase: P_SOURCE, decisions: { ...decisions, acknowledgeReplace: true }, confirm: { password: 'owner-pass-123', shopName } };
    expect((await call('POST', '/full-backup/restore', { ...again, decisions })).body.code).toBe('REPLACE_NOT_CONFIRMED');
    expect((await call('POST', '/full-backup/restore', { ...again, confirm: { password: 'owner-pass-123', shopName: 'not the name' } })).body.code).toBe('SHOP_NAME_MISMATCH');
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_sales'))[0].n).toBe(2);
    const safetyBefore = (await call('GET', '/full-backup/history')).body.safety.length;
    const tenantId = (await q('SELECT id FROM tenants'))[0].id;
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Entered after the backup', 'LATE-1', 1, 1)`, [tenantId]);
    const epochBeforeSecond = await epoch();
    const second = await job(await call('POST', '/full-backup/restore', again));
    expect(await epoch()).not.toBe(epochBeforeSecond);
    expect(second.state).toBe('done');
    expect(second.result).toMatchObject({ ok: true });
    expect(second.result.summary.controlDifferences).toBe(0);
    // the sequence: safety backup first, then staging, then the replacement
    const steps = second.log.join(' | ');
    expect(steps.indexOf('safety backup of the current shop')).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf('safety backup of the current shop')).toBeLessThan(steps.indexOf('private work area'));
    expect(steps.indexOf('private work area')).toBeLessThan(steps.indexOf('Replacing the current shop'));
    // the safety backup is in Backup History as a pre-restore backup, and it is a real, verified backup of the shop as it was
    const hist2 = (await call('GET', '/full-backup/history')).body;
    expect(hist2.safety.length).toBe(safetyBefore + 1);
    expect(hist2.safety[0]).toMatchObject({ verified: true });
    expect(hist2.safety[0].filename).toMatch(/_pre-restore\.dump$/);
    expect(hist2.restores).toHaveLength(1); // one record per backup content
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_sales'))[0].n).toBe(2);
    // the item entered after the backup is gone (replaced), and the previous state can be put back from the safety backup made just before
    expect((await q("SELECT COUNT(*)::int AS n FROM shop_products WHERE sku = 'LATE-1'"))[0].n).toBe(0);
    const oldest = hist2.safety[0];
    const undo = await call('POST', '/backups/restore', { filename: oldest.filename, shopName: (await q("SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants"))[0].n, password: 'owner-pass-123' });
    expect(undo.status).toBe(200);
    expect(await epoch()).not.toBe(epochBeforeSecond); // Restore Previous State replaces the data too
    expect((await q("SELECT COUNT(*)::int AS n FROM shop_products WHERE sku = 'LATE-1'"))[0].n).toBe(1);
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_sales'))[0].n).toBe(2);
  }, 300_000);

  it('PASSPHRASES: never in the database, the records, the reports, the files in the backup folders or the server output', async () => {
    const needles = [P_LOCAL, P_SOURCE];
    for (const n of needles) {
      expect((await q(`SELECT COUNT(*)::int AS c FROM audit_log WHERE to_jsonb(audit_log)::text LIKE '%' || $1 || '%'`, [n]))[0].c).toBe(0);
      expect((await q(`SELECT COUNT(*)::int AS c FROM restore_records WHERE to_jsonb(restore_records)::text LIKE '%' || $1 || '%'`, [n]))[0].c).toBe(0);
      expect(logged.filter((l) => l.includes(n))).toEqual([]);
    }
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of [...walk(path.join(root, 'backups')), ...(fs.existsSync(path.join(root, 'restore')) ? walk(path.join(root, 'restore')) : [])]) {
      if (f.endsWith('.json') || f.endsWith('.log') || f.endsWith('.txt')) {
        const t = fs.readFileSync(f, 'utf8');
        for (const n of needles) expect(t.includes(n), f).toBe(false);
      }
    }
  });
});
