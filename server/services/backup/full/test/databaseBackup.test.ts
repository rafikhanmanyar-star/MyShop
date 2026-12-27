/**
 * FB-3: the Standalone whole-database backup in the `.myshopbackup` container. No database needed: the dump is a stand-in file, because
 * packing/unpacking never reads it; what matters is that the bytes, the record and every uploaded file survive the trip, that damage and the wrong
 * kind are refused, and that unpacking yields an ordinary verified backup the existing restore accepts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packDatabaseBackup, unpackDatabaseBackup, DatabaseBackupError } from '../databaseBackup.js';
import { openBackup, verifyBackup } from '../container.js';
import { LEGACY_PICTURE_FOLDERS, PICTURE_FOLDERS, restorePictures, snapshotPictures, verifyPictures } from '../../pictures.js';

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const PASS = 'a long test passphrase for database backups';
const KDF = { m: 65536, t: 2 };

describe('FB-3: database-kind .myshopbackup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb3-'));
  const uploads = path.join(root, 'uploads');
  const backups = path.join(root, 'backups');
  const dump = path.join(backups, 'myshop_obostores_20261014-120000_1.2.12_manual.dump');
  const dumpBytes = crypto.randomBytes(300_000);
  let out = '';

  beforeAll(async () => {
    fs.mkdirSync(backups, { recursive: true });
    for (const [f, n, seed] of [['product', 'a.jpg', 1], ['product', 'b.png', 2], ['category', 'c1.png', 3], ['expense', 'rent.pdf', 4]] as const) {
      fs.mkdirSync(path.join(uploads, f), { recursive: true });
      fs.writeFileSync(path.join(uploads, f, n), Buffer.alloc(100 + seed, seed));
    }
    fs.writeFileSync(dump, dumpBytes);
    const pics = await snapshotPictures(`${dump}.pictures`, { root: uploads });
    fs.writeFileSync(`${dump}.json`, JSON.stringify({
      sha256: sha(dumpBytes), sizeBytes: dumpBytes.length, appVersion: '1.2.12', schemaVersion: 113, createdAt: '2026-10-14T12:00:00.000Z', kind: 'manual',
      rowCounts: { shop_products: 3 }, tables: 140, verified: true, shop: 'obostores', pictures: pics,
    }));
    const r = await packDatabaseBackup({
      dumpFile: dump, outPath: path.join(root, 'db.myshopbackup'), passphrase: PASS, kdf: KDF,
      source: { edition: 'simple', appVersion: '1.2.12' }, shop: { id: 't1', name: 'Obo Stores', companyName: null, slug: 'obostores' },
      storageZone: 'Asia/Karachi', businessZone: 'Asia/Karachi', schema: { migrationLevel: 113, migrationCount: 113, migrationNamesHash: 'x'.repeat(64) },
      toolVersion: 'test', stageDir: path.join(root, 'stage'),
    });
    out = r.outPath;
    expect(r).toMatchObject({ encrypted: true, files: 4 });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('the folders a Standalone shop writes to are all covered, and an older manifest keeps meaning product only', async () => {
    expect([...PICTURE_FOLDERS]).toEqual(['product', 'category', 'expense']);
    expect([...LEGACY_PICTURE_FOLDERS]).toEqual(['product']);
    const m = JSON.parse(fs.readFileSync(path.join(`${dump}.pictures`, 'PICTURES.json'), 'utf8'));
    expect(Object.keys(m.files).sort()).toEqual(['category/c1.png', 'expense/rent.pdf', 'product/a.jpg', 'product/b.png']);
    // a restore of a pre-1.2.12 manifest (no `folders`) must not delete the category/expense files that manifest never knew about
    const legacyDir = path.join(root, 'legacy.pictures');
    fs.cpSync(`${dump}.pictures`, legacyDir, { recursive: true });
    const lm = JSON.parse(fs.readFileSync(path.join(legacyDir, 'PICTURES.json'), 'utf8'));
    delete lm.folders;
    for (const k of Object.keys(lm.files)) if (!k.startsWith('product/')) delete lm.files[k];
    fs.writeFileSync(path.join(legacyDir, 'PICTURES.json'), JSON.stringify(lm));
    const live = path.join(root, 'live');
    fs.cpSync(uploads, live, { recursive: true });
    fs.writeFileSync(path.join(live, 'product', 'extra.jpg'), 'x');
    const res = await restorePictures(legacyDir, { root: live });
    expect(res.removed).toBe(1); // only the product folder was reconciled
    expect(fs.existsSync(path.join(live, 'category', 'c1.png'))).toBe(true);
    expect(fs.existsSync(path.join(live, 'expense', 'rent.pdf'))).toBe(true);
    // while a current manifest reconciles all three
    fs.writeFileSync(path.join(live, 'expense', 'stray.pdf'), 'x');
    const res2 = await restorePictures(`${dump}.pictures`, { root: live });
    expect(res2.removed).toBe(1);
    expect(fs.existsSync(path.join(live, 'expense', 'stray.pdf'))).toBe(false);
  });

  it('the file is encrypted, verifies, and holds the dump, its record and every upload', async () => {
    const head = fs.readFileSync(out).subarray(0, 8).toString('ascii');
    expect(head).toBe('MYSHOPBK');
    expect(fs.readFileSync(out).includes(dumpBytes.subarray(1000, 1064))).toBe(false); // not readable without the passphrase
    const v = await verifyBackup(out, PASS);
    expect(v.manifest.kind).toBe('database');
    expect(v.manifest.entries.map((e) => e.name).sort()).toEqual([
      'database/dump.pgdump', 'database/pictures.json', 'database/sidecar.json',
      'files/category/c1.png', 'files/expense/rent.pdf', 'files/product/a.jpg', 'files/product/b.png',
    ]);
    expect(v.manifest.source).toMatchObject({ edition: 'simple', schema: { lineage: 'standalone', migrationLevel: 113 }, databaseTimezone: 'Asia/Karachi' });
    expect(v.manifest.files).toMatchObject({ count: 4 });
    await expect(verifyBackup(out, 'a different passphrase')).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    await expect(verifyBackup(out, undefined)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
  });

  it('unpacking yields an ordinary verified backup: dump byte-identical, files identical, sidecar intact, pictures list valid', async () => {
    const dest = path.join(root, 'restored-backups');
    fs.mkdirSync(dest, { recursive: true });
    const u = await unpackDatabaseBackup(out, PASS, dest);
    expect(u.filename).toMatch(/^myshop_obostores-imported_20261014-120000_1\.2\.12_manual\.dump$/);
    const file = path.join(dest, u.filename);
    expect(sha(fs.readFileSync(file))).toBe(sha(dumpBytes));
    const sc = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
    expect(sc).toMatchObject({ verified: true, sha256: sha(dumpBytes), schemaVersion: 113, shop: 'obostores' });
    const v = await verifyPictures(`${file}.pictures`, sc.pictures.manifestSha256);
    expect(v).toMatchObject({ ok: true, count: 4 });
    for (const rel of ['product/a.jpg', 'product/b.png', 'category/c1.png', 'expense/rent.pdf']) {
      expect(sha(fs.readFileSync(path.join(`${file}.pictures`, rel)))).toBe(sha(fs.readFileSync(path.join(uploads, rel))));
    }
    expect(fs.readdirSync(dest).filter((n) => n.startsWith('.unpack-'))).toEqual([]); // no leftovers
    // a second import of the same file is refused, and nothing changes
    await expect(unpackDatabaseBackup(out, PASS, dest)).rejects.toMatchObject({ code: 'ALREADY_IMPORTED' });
    expect(fs.readdirSync(dest).sort()).toEqual([u.filename, `${u.filename}.json`, `${u.filename}.pictures`].sort());
  });

  it('refuses damage, a wrong passphrase and the wrong kind before anything is written', async () => {
    const dest = path.join(root, 'refused');
    fs.mkdirSync(dest, { recursive: true });
    const b = Buffer.from(fs.readFileSync(out));
    b[Math.floor(b.length * 0.5)] ^= 0x04;
    const bad = path.join(root, 'bad.myshopbackup');
    fs.writeFileSync(bad, b);
    await expect(unpackDatabaseBackup(bad, PASS, dest)).rejects.toMatchObject({ code: 'DAMAGED' });
    await expect(unpackDatabaseBackup(out, 'nope nope nope nope', dest)).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    expect(fs.readdirSync(dest)).toEqual([]);
    // a tenant-scoped Full Shop backup is not a database backup
    const { writeBackup, EntryStager } = await import('../container.js');
    const st = new EntryStager(path.join(root, 'stage-shop'));
    await st.addJson('controls/controls.json', 'controls', { x: 1 });
    const shopOut = path.join(root, 'shop.myshopbackup');
    const r = await openBackup(out, { passphrase: PASS });
    const m: any = JSON.parse(JSON.stringify(await r.manifest()));
    await r.close();
    const { entries: _e, contentHash: _c, format: _f, version: _v, minReaderVersion: _m, ...rest } = m;
    await writeBackup(shopOut, { ...rest, kind: 'shop', controls: null, files: { count: 0, bytes: 0 } }, st.entries, { passphrase: PASS, kdf: KDF });
    st.cleanup();
    const err = await unpackDatabaseBackup(shopOut, PASS, dest).catch((e) => e);
    expect(err).toBeInstanceOf(DatabaseBackupError);
    expect(err.code).toBe('WRONG_BACKUP_KIND');
    expect(err.message).toMatch(/Full Shop Restore/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('refuses to export a backup that was never verified, has changed, or whose files are damaged', async () => {
    const sc = JSON.parse(fs.readFileSync(`${dump}.json`, 'utf8'));
    const req = {
      dumpFile: dump, outPath: path.join(root, 'x.myshopbackup'), passphrase: PASS, kdf: KDF,
      source: { edition: 'simple' as const, appVersion: '1.2.12' }, shop: { id: 't1', name: 'S', companyName: null, slug: 's' },
      storageZone: 'UTC', businessZone: 'UTC', schema: { migrationLevel: 113, migrationCount: 113, migrationNamesHash: 'y'.repeat(64) }, toolVersion: 'test', stageDir: path.join(root, 'stage2'),
    };
    await expect(packDatabaseBackup({ ...req, passphrase: undefined })).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    fs.writeFileSync(`${dump}.json`, JSON.stringify({ ...sc, verified: false }));
    await expect(packDatabaseBackup(req)).rejects.toMatchObject({ code: 'NOT_VERIFIED' });
    fs.writeFileSync(`${dump}.json`, JSON.stringify({ ...sc, sha256: '0'.repeat(64) }));
    await expect(packDatabaseBackup(req)).rejects.toMatchObject({ code: 'DAMAGED' });
    fs.writeFileSync(`${dump}.json`, JSON.stringify(sc));
    fs.appendFileSync(path.join(`${dump}.pictures`, 'product', 'a.jpg'), 'tampered');
    await expect(packDatabaseBackup(req)).rejects.toMatchObject({ code: 'DAMAGED' });
    expect(fs.existsSync(req.outPath)).toBe(false);
  });
});
