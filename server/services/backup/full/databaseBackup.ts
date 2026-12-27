/**
 * FB-3: the Standalone's own whole-database backup in the edition-neutral `.myshopbackup` container (payload kind "database").
 *
 * The Standalone backup (backupService) is a verified `pg_dump -Fc` with a sidecar and a copy of the shop's uploaded files. This module only
 * WRAPS that, unchanged, into the one product format, so one file carries everything and one verification covers all of it:
 *
 *   database/dump.pgdump      the verified dump, byte for byte
 *   database/sidecar.json     the backup's own record (sha256 of the dump, schema version, row counts, pictures manifest hash)
 *   database/pictures.json    the files manifest (PICTURES.json)
 *   files/<folder>/<name>     the uploaded files (product pictures, category icons, expense attachments)
 *
 * Unpacking puts a backup back into the backup folder as an ordinary verified backup, so the existing, tested restore (sha check, newer-app
 * refusal, pre-restore backup, single transaction, migrations, files) is the ONLY restore path: nothing here writes to the database.
 * A "shop" payload (Cloud, tenant-scoped) is refused here with a pointer to Full Shop Restore.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EntryStager, openBackup, writeBackup, type ManifestInput } from './container.js';
import type { Manifest } from './format.js';
import { picturesDirOf, readPictureManifest, verifyPictures } from '../pictures.js';

export class DatabaseBackupError extends Error {
  constructor(public code: 'PASSPHRASE_REQUIRED' | 'NOT_VERIFIED' | 'DAMAGED' | 'WRONG_BACKUP_KIND' | 'ALREADY_IMPORTED', message: string) {
    super(message);
    this.name = 'DatabaseBackupError';
  }
}

export interface PackRequest {
  /** Absolute path of the verified dump in the backup folder (its `.json` sidecar and `.pictures` folder sit beside it). */
  dumpFile: string;
  outPath: string;
  passphrase?: string;
  allowPlain?: boolean;
  kdf?: { m?: number; t?: number; p?: number };
  source: { edition: 'cloud' | 'simple' | 'network' | 'unknown'; appVersion: string };
  shop: { id: string; name: string; companyName: string | null; slug: string | null };
  storageZone: string;
  businessZone: string;
  businessZoneRaw?: string | null;
  schema: { migrationLevel: number; migrationCount: number; migrationNamesHash: string };
  toolVersion: string;
  stageDir?: string;
}

export interface PackResult { outPath: string; bytes: number; contentHash: string; encrypted: boolean; files: number; fileBytes: number }

function fileSha(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

export async function packDatabaseBackup(req: PackRequest): Promise<PackResult> {
  if (!req.passphrase && !req.allowPlain) throw new DatabaseBackupError('PASSPHRASE_REQUIRED', 'A passphrase is required to write an encrypted backup file.');
  if (!fs.existsSync(req.dumpFile)) throw new DatabaseBackupError('DAMAGED', 'The backup to export was not found.');
  let sidecar: any;
  try { sidecar = JSON.parse(fs.readFileSync(`${req.dumpFile}.json`, 'utf8')); } catch { sidecar = null; }
  if (!sidecar?.verified) throw new DatabaseBackupError('NOT_VERIFIED', 'This backup was never verified; it cannot be exported.');
  if (sidecar.sha256 !== await fileSha(req.dumpFile)) throw new DatabaseBackupError('DAMAGED', 'This backup file has changed since it was made (damaged); it cannot be exported.');
  const picDir = picturesDirOf(req.dumpFile);
  const hasFiles = fs.existsSync(path.join(picDir, 'PICTURES.json'));
  if (hasFiles) {
    const v = await verifyPictures(picDir, sidecar.pictures?.manifestSha256);
    if (!v.ok) throw new DatabaseBackupError('DAMAGED', `The files kept with this backup are damaged (${v.problems.slice(0, 3).join('; ')}); it cannot be exported.`);
  }

  const stager = new EntryStager(req.stageDir);
  try {
    // the small records first: a Preview reads the sidecar without passing through the dump
    await stager.addJson('database/sidecar.json', 'sidecar', sidecar);
    let fileCount = 0;
    let fileBytes = 0;
    const pm = hasFiles ? readPictureManifest(picDir)! : null;
    if (hasFiles) await stager.addFile('database/pictures.json', 'meta', path.join(picDir, 'PICTURES.json'));
    await stager.addFile('database/dump.pgdump', 'database', req.dumpFile);
    if (pm) {
      for (const rel of Object.keys(pm.files).sort()) {
        await stager.addFile(`files/${rel}`, 'file', path.join(picDir, rel));
        fileCount += 1;
        fileBytes += pm.files[rel].bytes;
      }
    }
    const input: ManifestInput = {
      kind: 'database',
      createdAt: new Date().toISOString(),
      creator: { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, tool: 'myshop-full-backup', toolVersion: req.toolVersion },
      source: {
        edition: req.source.edition, appVersion: req.source.appVersion,
        schema: { lineage: 'standalone', ...req.schema },
        databaseTimezone: req.storageZone, databaseTimezoneEvidence: 'recorded convention (db_conventions)',
        businessTimezone: req.businessZone, businessTimezoneRaw: req.businessZoneRaw ?? null,
        shop: req.shop,
      },
      timestampPolicy: { id: 'storage-zone-preserve', version: 1, storageZone: req.storageZone, businessZone: req.businessZone },
      adapter: null,
      snapshot: null,
      tables: [],
      files: { count: fileCount, bytes: fileBytes },
      exclusions: { tables: [], columns: [], sourceOnly: [], files: [] },
      transformations: [],
      anomalies: [],
      controls: null,
    };
    const written = await writeBackup(req.outPath, input, stager.entries, { ...(req.passphrase ? { passphrase: req.passphrase } : {}), ...(req.kdf ? { kdf: req.kdf } : {}) });
    return { outPath: written.path, bytes: written.bytes, contentHash: written.contentHash, encrypted: written.encrypted, files: fileCount, fileBytes };
  } finally {
    stager.cleanup();
  }
}

export interface UnpackResult { filename: string; manifest: Manifest; files: number; sidecar: any }

async function writeEntry(e: { chunks(): AsyncGenerator<Buffer> }, to: string): Promise<void> {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const ws = fs.createWriteStream(to);
  try {
    for await (const chunk of e.chunks()) {
      if (!ws.write(chunk)) await new Promise<void>((r) => ws.once('drain', () => r()));
    }
  } finally {
    await new Promise<void>((resolve, reject) => ws.end((err?: Error | null) => (err ? reject(err) : resolve())));
  }
}

/**
 * Verify a database-kind `.myshopbackup` end to end and unpack it into `backupDir` as an ordinary verified backup. Nothing outside `backupDir`
 * is touched and the live database is never read or written. The caller then restores it with the normal restore.
 */
export async function unpackDatabaseBackup(file: string, passphrase: string | undefined, backupDir: string): Promise<UnpackResult> {
  const opts = passphrase ? { passphrase } : {};
  const first = await openBackup(file, opts);
  let manifest: Manifest;
  try {
    manifest = await first.manifest();
    if (manifest.kind !== 'database') {
      throw new DatabaseBackupError('WRONG_BACKUP_KIND', 'This file is a Full Shop backup (made from a shop on the Cloud or another edition). Use Full Shop Restore on a new shop; the whole-database restore does not take it.');
    }
    await first.verify(); // every byte authenticated and hashed before anything is unpacked
  } finally {
    await first.close().catch(() => undefined);
  }

  const tmp = fs.mkdtempSync(path.join(backupDir, '.unpack-'));
  try {
    const dump = path.join(tmp, 'x.dump');
    const pics = `${dump}.pictures`;
    let sidecar: any = null;
    let pm: any = null;
    let files = 0;
    let dumpWritten = false;
    const reader = await openBackup(file, opts);
    try {
      await reader.manifest();
      for await (const e of reader.entries()) {
        if (e.name === 'database/dump.pgdump') { await writeEntry(e, dump); dumpWritten = true; }
        else if (e.name === 'database/sidecar.json') sidecar = JSON.parse((await e.buffer()).toString('utf8'));
        else if (e.name === 'database/pictures.json') { const buf = await e.buffer(); pm = JSON.parse(buf.toString('utf8')); fs.mkdirSync(pics, { recursive: true }); fs.writeFileSync(path.join(pics, 'PICTURES.json'), buf); }
        else if (e.name.startsWith('files/')) {
          const rel = e.name.slice('files/'.length);
          if (rel.split('/').some((p) => p === '..' || p === '' || p.startsWith('.'))) throw new DatabaseBackupError('DAMAGED', `unsafe file name ${e.name}`);
          await writeEntry(e, path.join(pics, rel));
          files += 1;
        } else await e.skip();
      }
    } finally {
      await reader.close().catch(() => undefined);
    }
    if (!dumpWritten || !sidecar) throw new DatabaseBackupError('DAMAGED', 'The backup does not contain a database dump and its record.');
    if (sidecar.sha256 !== await fileSha(dump)) throw new DatabaseBackupError('DAMAGED', 'The database inside the file does not match its record.');
    if (pm) {
      // the sidecar's manifest hash covers the exact bytes of PICTURES.json, which are written back unchanged
      const v = await verifyPictures(pics, sidecar.pictures?.manifestSha256);
      if (!v.ok) throw new DatabaseBackupError('DAMAGED', `The files inside the backup do not match their list (${v.problems.slice(0, 3).join('; ')}).`);
    }
    const digits = String(sidecar.createdAt ?? manifest.createdAt).replace(/\D/g, '').slice(0, 14).padEnd(14, '0');
    const stamp = `${digits.slice(0, 8)}-${digits.slice(8, 14)}`; // the backup folder's own naming: YYYYMMDD-HHmmss
    const shop = String(sidecar.shop ?? 'shop').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'shop';
    const ver = String(sidecar.appVersion ?? 'x').replace(/[^0-9a-z.-]/gi, '') || 'x';
    const filename = `myshop_${shop}-imported_${stamp}_${ver}_manual.dump`; // matches the backup folder's file rule, so the ordinary restore accepts it
    const dest = path.join(backupDir, filename);
    if (fs.existsSync(dest) || fs.existsSync(`${dest}.json`)) throw new DatabaseBackupError('ALREADY_IMPORTED', 'This backup file has already been imported.');
    // files first, the sidecar LAST: a backup without its sidecar is not listed, so a crash here leaves nothing half-imported that looks valid
    if (fs.existsSync(pics)) fs.renameSync(pics, picturesDirOf(dest));
    fs.renameSync(dump, dest);
    fs.writeFileSync(`${dest}.json`, JSON.stringify({ ...sidecar, verified: true }, null, 2));
    return { filename, manifest, files, sidecar };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
