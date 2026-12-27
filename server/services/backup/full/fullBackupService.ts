/**
 * Full Backup & Restore for the Standalone app (productizing the proven service layer; nothing of the design changes).
 *
 *   create   a verified whole-shop backup file (`.myshopbackup`, kind "database", encrypted with the owner's passphrase)
 *   verify   read the file end to end with the passphrase (every byte authenticated and hashed)
 *   preview  what a restore would do, from the file alone (writes nothing)
 *   restore  kind "shop" (a Cloud shop): staging -> exact reconciliation -> atomic activation into a freshly set-up shop;
 *            kind "database" (this app's own backup): unpacked into the backup folder, then the ordinary restore
 *
 * The passphrase exists only in the arguments of a call. It is never stored, logged, written into a report, a sidecar or the database, and
 * the history of backups records only what is not secret (time, size, shop, file hash). Long operations run as jobs the screen polls.
 */
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { BackupError as ContainerError, MESSAGES } from './errors.js';
import { inspectHeader, openBackup, verifyBackup } from './container.js';
import { DatabaseBackupError } from './databaseBackup.js';
import { activateRestore, recoverRestores, type RestoreOutcome } from './restoreActivate.js';
import { inspectDestination } from './restoreDestination.js';
import { discardStaging, previewRestore, RestoreBlocked, stageRestore, type RestoreDecisions, type RestoreEnv, type RestorePreview } from './restoreStage.js';
import type { Finding } from './exporter.js';
import type { Manifest } from './format.js';
import { appSchemaVersion, BackupError, clearRestoreIncomplete, getBackupDir, getBackupService, maintenance, restoreIncomplete, safetyBackupError } from '../../backupService.js';
import { uploadsRoot } from '../pictures.js';
import { bumpDataEpoch } from '../../dataEpoch.js';
import { getDatabaseService, resetStorageTimezone, ensureStorageTimezone } from '../../databaseService.js';

export const FULL_EXT = '.myshopbackup';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.myshopbackup$/;
const ID_RE = /^[a-f0-9]{32}$/;
export const MIN_PASSPHRASE = 10;
const MAX_UPLOAD_BYTES = 8 * 1024 ** 3;
const UPLOAD_MAX_AGE_MS = 24 * 3600_000;
const JOB_KEEP_MS = 3600_000;

export class FullBackupError extends Error {
  constructor(public status: number, public code: string, message: string, public findings?: Finding[]) {
    super(message);
    this.name = 'FullBackupError';
  }
}

export type FileRef = { kind: 'history'; name: string } | { kind: 'upload'; id: string };

export interface FullBackupInfo {
  id: string;
  filename: string;
  createdAt: string;
  sizeInBytes: number;
  sha256: string;
  shop: string;
  appVersion: string;
  schemaVersion: number;
  files: number;
  rowCounts: Record<string, number> | null;
  secondCopy: boolean;
  encrypted: true;
}

export interface VerifyOutcome {
  ok: true;
  kind: 'shop' | 'database';
  encrypted: boolean;
  formatVersion: number;
  shop: { name: string; companyName: string | null };
  createdAt: string;
  entries: number;
  bytes: number;
  contentHash: string;
  seconds: number;
}

/** `value` = after the restore (the backup's figure); `current` = the shop as it is now (only when the shop holds business data). */
export interface Figure { group: string; label: string; value: string | number; unit?: 'money' | 'qty' | 'count' | 'text'; current?: string | number }
export interface PreviewTransformation { id: string; title: string; text: string }
export interface UserPreview {
  kind: 'shop' | 'database';
  file: { encrypted: boolean; bytes: number; formatVersion: number };
  canRestore: boolean;
  /** What the owner must tick before the restore button works. */
  requiredAcknowledgements: string[];
  source: {
    shopName: string; companyName: string | null; createdAt: string; edition: string; appVersion: string;
    schema: string; storageTimezone: string; businessTimezone: string; contentHash: string;
  };
  destination: { shop: string; owner: string; fresh: boolean; replacesCurrentData: boolean; /** What the restore replaces, in the owner's words (only when the shop holds business data). */ replaces: { label: string; count: number }[]; localUsers: number };
  figures: Figure[];
  files: { found: number; references: number; missing: number; damaged: number; refused: number; megabytes: number };
  transformations: PreviewTransformation[];
  exclusions: { what: string; why: string; rows?: number }[];
  users: { username: string; name: string; role: string | null; willBecome: string; renamed: boolean }[];
  /** Facts about the source business that the restore carries exactly and never repairs. Labelled SOURCE DATA ANOMALY on screen. */
  sourceAnomalies: { code: string; title: string; count: number; note: string }[];
  /** Why the restore cannot start (nothing is changed). */
  blockers: { code: string; message: string }[];
  timezoneNote: string;
}

export interface JobView {
  id: string;
  kind: 'create' | 'verify' | 'restore';
  state: 'running' | 'done' | 'failed';
  step: string;
  log: string[];
  startedAt: string;
  finishedAt: string | null;
  result?: unknown;
  error?: { code: string; message: string; findings?: Finding[] };
}

const TRANSFORM_TEXT: Record<string, [string, string]> = {
  'tenant-remap': ['Records are attached to this shop', 'Every restored record becomes part of this shop. Record numbers (ids) are kept.'],
  'tenant-identity': ['Shop profile is copied', 'The shop name, company, phone, address and calendar are copied from the backup. This PC keeps its own shop ID.'],
  'auth-reset': ['Old user accounts become history', 'The users of the old shop are kept only as names on past sales and entries. They cannot sign in, and no password, PIN or session is restored. The owner account made on this PC stays the active owner.'],
  'reservation-reset': ['Stock held for old online orders is released', 'Quantity that the old shop was still holding for cancelled online orders is set back to zero so it cannot hide stock. Both numbers are shown in the result.'],
  'historical-shifts': ['Old counter shifts and terminals are kept as history', 'The old shop\'s shifts and counters stay in the reports exactly as they were (including a shift that was still open). They never block opening today\'s shift or closing the day.'],
  'seed-replacement': ['Starter records are replaced by the shop\'s own', 'The chart of accounts, branch, store and settings created when this PC was set up are replaced by those of the backup.'],
  'timestamps': ['Dates and times are copied exactly', 'Nothing is shifted. This PC will read stored times in the same zone as the old shop, and the shop keeps its own calendar for report days.'],
  'file-paths': ['Pictures are saved on this PC', 'Every picture in the backup is checked and saved here; items point to the saved copy. An item whose picture is missing or damaged is left without a picture and listed.'],
  'schedules-inactive': ['Recurring items come back switched off', 'Recurring expenses are restored inactive until you turn them on.'],
};

const ANOMALY_TITLE: Record<string, string> = {
  BATCH_STOCK_DRIFT: 'Batch quantities do not add up to the stock count',
  NEGATIVE_STOCK: 'Stock below zero',
  DUPLICATE_BARCODE: 'The same barcode on more than one item',
  NAME_WHITESPACE: 'Item names with spaces at the start or end',
  SKU_WHITESPACE: 'Item codes with spaces at the start or end',
  LEDGER_UNBALANCED_JOURNAL: 'A journal entry whose debits and credits differ',
  ABSURD_TOTAL_PAID: 'Sales whose "paid" amount is far larger than the invoice',
  COUNTER_LEDGER_MISMATCH: 'Stock counts that differ from their movements',
  STALE_RESERVATION: 'Stock held for old online orders',
  OPEN_SHIFT: 'A counter shift that was never closed',
  SALES_WITHOUT_SHIFT: 'Sales not tied to a shift',
  DANGLING_SOFT_REFERENCE: 'Entries pointing at documents that no longer exist',
  REFERENCE_TO_EXCLUDED_RECORD: 'Entries pointing at records of features this edition does not have',
};

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'shop';
const stampOf = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const sha256File = (file: string): Promise<string> => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

export function checkPassphrase(p: unknown): string {
  if (typeof p !== 'string' || p.trim().length < MIN_PASSPHRASE) throw new FullBackupError(400, 'PASSPHRASE_TOO_SHORT', `The passphrase must have at least ${MIN_PASSPHRASE} characters.`);
  return p;
}

/** The one HTTP shape of every error of this feature (used by the routes). */
export function describeError(e: any): { status: number; body: { error: string; code: string; findings?: Finding[] } } {
  if (e instanceof FullBackupError) return { status: e.status, body: { error: e.message, code: e.code, ...(e.findings ? { findings: e.findings } : {}) } };
  if (e instanceof ContainerError) {
    const status = e.code === 'PASSPHRASE_REQUIRED' ? 400 : e.code === 'INVALID_PASSPHRASE' ? 403 : 422;
    return { status, body: { error: e.message, code: e.code } };
  }
  if (e instanceof RestoreBlocked) return { status: 409, body: { error: e.message, code: e.code, findings: e.findings } };
  if (e instanceof DatabaseBackupError) return { status: e.code === 'PASSPHRASE_REQUIRED' ? 400 : 409, body: { error: e.message, code: e.code } };
  if (e instanceof BackupError) return { status: e.status, body: { error: e.message, code: e.code } };
  return { status: 500, body: { error: 'The request failed. Nothing was changed unless the result says so.', code: 'FAILED' } };
}

class Busy { running: string | null = null; }

export class FullBackupService {
  private busy = new Busy();
  private jobs = new Map<string, JobView & { _t: number }>();

  // ---- folders ------------------------------------------------------------------------------------------------------------------------------

  fullDir(): string {
    const d = path.join(getBackupDir(), 'full');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  incomingDir(): string {
    const d = path.join(process.cwd(), 'restore-incoming');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  private sweepIncoming(now = Date.now()): void {
    const d = this.incomingDir();
    for (const f of fs.readdirSync(d)) {
      try { if (now - fs.statSync(path.join(d, f)).mtimeMs > UPLOAD_MAX_AGE_MS) fs.rmSync(path.join(d, f), { force: true }); } catch { /* gone */ }
    }
  }

  private env(preRestore: boolean, log?: (m: string) => void): RestoreEnv {
    const url = process.env.DATABASE_URL;
    if (!url) throw new FullBackupError(500, 'NO_DATABASE', 'The database is not configured.');
    return {
      connectionString: url,
      dataRoot: process.cwd(),
      uploadsRoot: uploadsRoot(),
      actor: { id: 'full-restore' },
      ...(log ? { log } : {}),
      ...(preRestore ? { preRestoreBackup: async () => { const b = await getBackupService().createBackup('pre-restore'); return { filename: b.filename }; } } : {}),
    };
  }

  resolve(ref: FileRef): string {
    if (ref?.kind === 'history') {
      if (!NAME_RE.test(String(ref.name))) throw new FullBackupError(400, 'BAD_NAME', 'Invalid backup name.');
      const p = path.join(this.fullDir(), ref.name);
      if (!fs.existsSync(p)) throw new FullBackupError(404, 'NOT_FOUND', 'That backup file is no longer in the backup folder.');
      return p;
    }
    if (ref?.kind === 'upload') {
      if (!ID_RE.test(String(ref.id))) throw new FullBackupError(400, 'BAD_UPLOAD', 'The chosen file is not known. Choose it again.');
      const p = path.join(this.incomingDir(), `${ref.id}${FULL_EXT}`);
      if (!fs.existsSync(p)) throw new FullBackupError(410, 'UPLOAD_EXPIRED', 'The chosen file is no longer available (it is kept for 24 hours). Choose it again.');
      return p;
    }
    throw new FullBackupError(400, 'BAD_FILE', 'Choose a backup file.');
  }

  /** Stream a chosen file to disk (never held in memory) and tell at once whether it can be a backup of this version. */
  async receiveUpload(body: Readable): Promise<{ id: string; bytes: number; encrypted: boolean; formatVersion: number }> {
    this.sweepIncoming();
    const id = randomBytes(16).toString('hex');
    const file = path.join(this.incomingDir(), `${id}${FULL_EXT}`);
    let bytes = 0;
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(file);
      const fail = (e: Error) => { out.destroy(); fs.rmSync(file, { force: true }); reject(e); };
      body.on('data', (c: Buffer) => {
        bytes += c.length;
        if (bytes > MAX_UPLOAD_BYTES) { body.destroy(); fail(new FullBackupError(413, 'FILE_TOO_LARGE', 'The file is larger than 8 GB.')); }
      });
      body.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => resolve());
      body.pipe(out);
    });
    if (!bytes) { fs.rmSync(file, { force: true }); throw new FullBackupError(400, 'FILE_MISSING', 'Choose a MyShop backup file (.myshopbackup).'); }
    try {
      const head = await inspectHeader(file); // NOT_A_BACKUP is thrown here; a newer format comes back unsupported
      if (!head.supported) throw new ContainerError('UNSUPPORTED_VERSION', MESSAGES.UNSUPPORTED_VERSION, { formatVersion: head.formatVersion });
      return { id, bytes, encrypted: head.encrypted, formatVersion: head.formatVersion };
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
  }

  discardUpload(id: string): void {
    if (ID_RE.test(id)) fs.rmSync(path.join(this.incomingDir(), `${id}${FULL_EXT}`), { force: true });
  }

  // ---- jobs ---------------------------------------------------------------------------------------------------------------------------------

  private startJob(kind: JobView['kind'], fn: (set: (step: string) => void) => Promise<unknown>): JobView {
    if (this.busy.running) throw new FullBackupError(409, 'BUSY', `Another backup or restore is running (${this.busy.running}). Wait until it finishes.`);
    for (const [k, j] of this.jobs) if (Date.now() - j._t > JOB_KEEP_MS && j.state !== 'running') this.jobs.delete(k);
    const id = randomBytes(12).toString('hex');
    const job: JobView & { _t: number } = { id, kind, state: 'running', step: 'Starting…', log: [], startedAt: new Date().toISOString(), finishedAt: null, _t: Date.now() };
    this.jobs.set(id, job);
    this.busy.running = kind;
    const set = (step: string) => { job.step = step; job.log.push(step); if (job.log.length > 300) job.log.shift(); };
    void (async () => {
      try {
        job.result = await fn(set);
        job.state = 'done';
        job.step = 'Finished';
      } catch (e: any) {
        const d = describeError(e);
        job.error = { code: d.body.code, message: d.body.error, ...(d.body.findings ? { findings: d.body.findings } : {}) };
        job.state = 'failed';
        if (d.status === 500) console.error(`[full-backup] ${kind} failed:`, e instanceof Error ? e.message : e);
      } finally {
        job.finishedAt = new Date().toISOString();
        job._t = Date.now();
        this.busy.running = null;
      }
    })();
    return this.view(job);
  }

  private view(j: JobView & { _t?: number }): JobView {
    const { _t, ...rest } = j as JobView & { _t?: number };
    return { ...rest, log: [...j.log] };
  }

  getJob(id: string): JobView {
    const j = this.jobs.get(id);
    if (!j) throw new FullBackupError(404, 'JOB_UNKNOWN', 'That operation is not known (MyShop may have been restarted). Check the history.');
    return this.view(j);
  }

  // ---- create -------------------------------------------------------------------------------------------------------------------------------

  startCreate(passphrase: unknown): JobView {
    const pass = checkPassphrase(passphrase);
    return this.startJob('create', async (set) => this.create(pass, set));
  }

  async create(passphrase: string, set: (s: string) => void = () => undefined): Promise<FullBackupInfo> {
    const bs = getBackupService();
    const db = getDatabaseService();
    set('Making a verified backup of the shop data…');
    const base = await bs.createBackup('manual');
    const shop = (await db.query("SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants ORDER BY created_at ASC LIMIT 1"))[0]?.n ?? 'shop';
    const created = new Date();
    const filename = `myshop-full_${slug(String(shop))}_${stampOf(created)}${FULL_EXT}`;
    const out = path.join(this.fullDir(), filename);
    const part = `${out}.partial`;
    try {
      set('Packing the data and pictures into one encrypted file…');
      const ex = await bs.exportFull(base.filename, part, passphrase);
      set('Checking the new file by reading it back with the passphrase…');
      const v = await verifyBackup(part, passphrase);
      if (v.manifest.kind !== 'database') throw new FullBackupError(500, 'BACKUP_FAILED', 'The new file did not read back as expected.');
      fs.renameSync(part, out);
      const sidecar = (() => { try { return JSON.parse(fs.readFileSync(path.join(getBackupDir(), `${base.filename}.json`), 'utf8')); } catch { return null; } })();
      const info: FullBackupInfo = {
        id: filename, filename, createdAt: created.toISOString(), sizeInBytes: fs.statSync(out).size, sha256: await sha256File(out),
        shop: String(shop), appVersion: sidecar?.appVersion ?? '', schemaVersion: sidecar?.schemaVersion ?? appSchemaVersion(), files: ex.files,
        rowCounts: sidecar?.rowCounts ?? null, secondCopy: false, encrypted: true,
      };
      info.secondCopy = await this.copyToSecond(out, info.sha256, set);
      fs.writeFileSync(`${out}.json`, JSON.stringify({ ...info }, null, 2));
      return info;
    } catch (e) {
      fs.rmSync(part, { force: true });
      throw e;
    }
  }

  private async copyToSecond(file: string, sha: string, set: (s: string) => void): Promise<boolean> {
    try {
      const folder = (await getBackupService().getSettings()).secondFolder;
      if (!folder || !fs.existsSync(folder)) return false;
      set('Copying the file to the second location and checking the copy…');
      const dest = path.join(folder, path.basename(file));
      fs.copyFileSync(file, dest);
      if ((await sha256File(dest)) !== sha) { fs.rmSync(dest, { force: true }); return false; }
      return true;
    } catch {
      return false;
    }
  }

  // ---- history ------------------------------------------------------------------------------------------------------------------------------

  list(): FullBackupInfo[] {
    const d = this.fullDir();
    const out: FullBackupInfo[] = [];
    for (const f of fs.readdirSync(d)) {
      if (!NAME_RE.test(f)) continue;
      const full = path.join(d, f);
      let info: Partial<FullBackupInfo> = {};
      try { info = JSON.parse(fs.readFileSync(`${full}.json`, 'utf8')); } catch { /* a file without its record is still listed */ }
      const st = fs.statSync(full);
      out.push({
        id: f, filename: f, createdAt: info.createdAt ?? st.mtime.toISOString(), sizeInBytes: st.size, sha256: info.sha256 ?? '', shop: info.shop ?? '', appVersion: info.appVersion ?? '',
        schemaVersion: info.schemaVersion ?? 0, files: info.files ?? 0, rowCounts: info.rowCounts ?? null, secondCopy: !!info.secondCopy, encrypted: true,
      });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async restores(): Promise<{ restoreId: string; restoredAt: string; sourceShop: string | null; backupCreatedAt: string | null; ok: boolean | null; preRestoreBackup: string | null; sourceSchema: string | null }[]> {
    const rows = await getDatabaseService().query(
      `SELECT restore_id, restored_at, source_shop_name, backup_created_at, pre_restore_backup, source_lineage, source_schema_level, (report->>'ok')::boolean AS ok FROM restore_records ORDER BY restored_at DESC`,
    ).catch(() => []);
    return rows.map((r: any) => ({
      restoreId: r.restore_id, restoredAt: new Date(r.restored_at).toISOString(), sourceShop: r.source_shop_name ?? null,
      backupCreatedAt: r.backup_created_at ? new Date(r.backup_created_at).toISOString() : null, ok: r.ok ?? null, preRestoreBackup: r.pre_restore_backup ?? null,
      sourceSchema: r.source_lineage ? `${r.source_lineage} level ${r.source_schema_level}` : null,
    }));
  }

  /** The safety backups made before every restore: the owner can put the previous state back from them. */
  async safetyBackups(): Promise<{ filename: string; createdAt: string; sizeInBytes: number; appVersion: string | null; verified: boolean }[]> {
    const all = await getBackupService().listBackups();
    return all.filter((b) => b.kind === 'pre-restore').map((b) => ({ filename: b.filename, createdAt: b.createdAt, sizeInBytes: b.sizeInBytes, appVersion: b.appVersion, verified: b.verified }));
  }

  async restoreReport(restoreId: string): Promise<unknown> {
    const r = (await getDatabaseService().query('SELECT report FROM restore_records WHERE restore_id = $1', [restoreId]))[0];
    if (!r?.report) throw new FullBackupError(404, 'REPORT_UNKNOWN', 'There is no report for that restore.');
    return r.report;
  }

  // ---- verify -------------------------------------------------------------------------------------------------------------------------------

  startVerify(ref: FileRef, passphrase: unknown): JobView {
    const file = this.resolve(ref);
    const pass = typeof passphrase === 'string' ? passphrase : undefined;
    return this.startJob('verify', async (set) => {
      set('Opening the file…');
      const t0 = Date.now();
      const head = await inspectHeader(file);
      set('Reading every part of the file and checking it…');
      const v = await verifyBackup(file, pass);
      const out: VerifyOutcome = {
        ok: true, kind: v.manifest.kind, encrypted: head.encrypted, formatVersion: head.formatVersion,
        shop: { name: v.manifest.source.shop.name, companyName: v.manifest.source.shop.companyName }, createdAt: v.manifest.createdAt,
        entries: v.entries, bytes: v.bytes, contentHash: v.contentHash, seconds: Math.round((Date.now() - t0) / 100) / 10,
      };
      return out;
    });
  }

  // ---- preview ------------------------------------------------------------------------------------------------------------------------------

  async preview(ref: FileRef, passphrase: unknown, decisions: RestoreDecisions = {}): Promise<UserPreview> {
    const file = this.resolve(ref);
    const pass = typeof passphrase === 'string' ? passphrase : undefined;
    const head = await inspectHeader(file);
    const reader = await openBackup(file, pass ? { passphrase: pass } : {});
    let manifest: Manifest;
    let sidecar: any = null;
    try {
      manifest = await reader.manifest();
      if (manifest.kind === 'database') {
        for await (const e of reader.entries()) {
          if (e.name === 'database/sidecar.json') { sidecar = JSON.parse((await e.buffer()).toString('utf8')); break; }
          await e.skip();
        }
      }
    } finally {
      await reader.close().catch(() => undefined);
    }
    if (manifest.kind === 'database') return this.previewDatabase(manifest, head, sidecar);
    const p = await previewRestore(this.env(false), file, pass, decisions);
    return this.previewShop(p);
  }

  private async previewDatabase(m: Manifest, head: { encrypted: boolean; sizeBytes: number; formatVersion: number }, sidecar: any): Promise<UserPreview> {
    const db = getDatabaseService();
    const cur = (await db.query("SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants ORDER BY created_at ASC LIMIT 1"))[0]?.n ?? '';
    const blockers: UserPreview['blockers'] = [];
    if ((sidecar?.schemaVersion ?? 0) > appSchemaVersion()) blockers.push({ code: 'NEWER_BACKUP', message: `This backup comes from a newer MyShop (${sidecar?.appVersion ?? 'unknown'}). Install that version first, then restore.` });
    if (!sidecar?.verified) blockers.push({ code: 'NOT_VERIFIED', message: 'This backup was never verified; it cannot be restored.' });
    const rc = sidecar?.rowCounts ?? {};
    const figures: Figure[] = [
      { group: 'Items', label: 'Items', value: rc.products ?? 0, unit: 'count' },
      { group: 'Sales', label: 'Sales', value: rc.sales ?? 0, unit: 'count' },
      { group: 'Customers', label: 'Customers', value: rc.customers ?? 0, unit: 'count' },
      { group: 'Customers', label: 'Khata entries', value: rc.khataEntries ?? 0, unit: 'count' },
      { group: 'Pictures and files', label: 'Pictures and files', value: m.files.count, unit: 'count' },
    ];
    return {
      kind: 'database',
      file: { encrypted: head.encrypted, bytes: head.sizeBytes, formatVersion: head.formatVersion },
      canRestore: blockers.length === 0,
      requiredAcknowledgements: ['acknowledgeReplace'],
      source: {
        shopName: m.source.shop.name, companyName: m.source.shop.companyName, createdAt: m.createdAt, edition: m.source.edition, appVersion: m.source.appVersion,
        schema: `${m.source.schema.lineage} level ${m.source.schema.migrationLevel}`, storageTimezone: m.timestampPolicy.storageZone, businessTimezone: m.timestampPolicy.businessZone, contentHash: m.contentHash,
      },
      destination: { shop: String(cur), owner: '', fresh: false, replacesCurrentData: true, replaces: [], localUsers: 0 },
      figures,
      files: { found: m.files.count, references: m.files.count, missing: 0, damaged: 0, refused: 0, megabytes: Math.round(m.files.bytes / 1048576) },
      transformations: [],
      exclusions: [],
      users: [],
      sourceAnomalies: [],
      blockers,
      timezoneNote: 'This is a whole-shop backup made by MyShop on a computer like this one. Restoring it replaces everything on this PC with the backup exactly as it was (a safety backup of the current data is made first).',
    };
  }

  private previewShop(p: RestorePreview): UserPreview {
    const c = p.contents;
    const num = (k: string) => c[k] ?? 0;
    const replacing = p.destination.hasBusinessData;
    const cur = (k: string): { current?: string | number } => (replacing ? { current: p.current[k] ?? 0 } : {});
    const figures: Figure[] = [
      { group: 'Items', label: 'Items (SKUs)', value: num('SKUs'), unit: 'count', ...cur('SKUs') },
      { group: 'Items', label: 'Active items', value: num('Active SKUs'), unit: 'count', ...cur('Active SKUs') },
      { group: 'Pictures and files', label: 'Pictures found', value: num('Product pictures found'), unit: 'count', ...cur('Product pictures found') },
      { group: 'Pictures and files', label: 'Pictures missing / damaged / refused', value: num('Pictures missing / damaged / refused'), unit: 'text', ...cur('Pictures missing / damaged / refused') },
      { group: 'Inventory', label: 'Stock quantity on hand', value: num('Stock quantity on hand'), unit: 'qty', ...cur('Stock quantity on hand') },
      { group: 'Inventory', label: 'Stock value', value: num('Stock value (reported basis)'), unit: 'money', ...cur('Stock value (reported basis)') },
      { group: 'Inventory', label: 'Batches', value: num('Batches'), unit: 'count', ...cur('Batches') },
      { group: 'Inventory', label: 'Stock movements', value: num('Inventory movements'), unit: 'count', ...cur('Inventory movements') },
      { group: 'Inventory', label: 'Stock held for old online orders (set to 0)', value: 0, unit: 'qty', ...cur('Reserved quantity (reset to 0)') },
      { group: 'Customers', label: 'Customers', value: num('Customers'), unit: 'count', ...cur('Customers') },
      { group: 'Customers', label: 'Khata outstanding', value: num('Khata outstanding'), unit: 'money', ...cur('Khata outstanding') },
      { group: 'Customers', label: 'Customer payments received (Khata credits)', value: num('Customer receipts (khata credits)'), unit: 'money', ...cur('Customer receipts (khata credits)') },
      { group: 'Suppliers', label: 'Suppliers', value: num('Suppliers'), unit: 'count', ...cur('Suppliers') },
      { group: 'Suppliers', label: 'Purchase bills', value: num('Purchase bills'), unit: 'count', ...cur('Purchase bills') },
      { group: 'Suppliers', label: 'Amount owed to suppliers', value: num('Supplier balances due'), unit: 'money', ...cur('Supplier balances due') },
      { group: 'Suppliers', label: 'Supplier payments', value: num('Supplier payments'), unit: 'count', ...cur('Supplier payments') },
      { group: 'Sales', label: 'Sales invoices', value: num('Sales invoices'), unit: 'count', ...cur('Sales invoices') },
      { group: 'Sales', label: 'Sales total', value: num('Sales total'), unit: 'money', ...cur('Sales total') },
      { group: 'Sales', label: 'Sales returns', value: num('Sales returns'), unit: 'count', ...cur('Sales returns') },
      { group: 'Expenses', label: 'Expenses', value: num('Expenses'), unit: 'count', ...cur('Expenses') },
      { group: 'Expenses', label: 'Expenses total', value: num('Expenses total'), unit: 'money', ...cur('Expenses total') },
      { group: 'Accounting', label: 'Journal entries', value: num('Journal entries'), unit: 'count', ...cur('Journal entries') },
      { group: 'Accounting', label: 'Ledger debits', value: num('Ledger debits'), unit: 'money', ...cur('Ledger debits') },
      { group: 'Accounting', label: 'Ledger credits', value: num('Ledger credits'), unit: 'money', ...cur('Ledger credits') },
      { group: 'Counters', label: 'Shifts (kept as history)', value: num('Shifts (restored as history)'), unit: 'count', ...cur('Shifts (restored as history)') },
      { group: 'Counters', label: 'Terminals (kept as history)', value: num('Terminals (restored as history)'), unit: 'count', ...cur('Terminals (restored as history)') },
    ];
    const s = p.backup.source;
    const blockers: UserPreview['blockers'] = p.findings.filter((f) => f.severity === 'block').map((f) => ({ code: f.code, message: f.message }));
    return {
      kind: 'shop',
      file: p.file,
      canRestore: p.canRestore,
      requiredAcknowledgements: p.requiredAcknowledgements,
      source: {
        shopName: s.shop.name, companyName: s.shop.companyName, createdAt: p.backup.createdAt, edition: s.edition, appVersion: s.appVersion,
        schema: `${s.schema.lineage} level ${s.schema.migrationLevel}`, storageTimezone: p.timezone.sourceStorageZone, businessTimezone: p.timezone.sourceBusinessZone, contentHash: p.backup.contentHash,
      },
      destination: {
        shop: p.destination.shop, owner: p.destination.owner, fresh: !replacing, replacesCurrentData: replacing, localUsers: p.destination.localUsers,
        replaces: replacing ? ([['SKUs', 'Items'], ['Customers', 'Customers'], ['Suppliers', 'Suppliers'], ['Sales invoices', 'Sales invoices'], ['Purchase bills', 'Purchase bills'], ['Journal entries', 'Journal entries']] as const).map(([k, label]): { label: string; count: number } => ({ label, count: Number(p.current[k] ?? 0) })).filter((r) => r.count > 0).concat(p.destination.uploadFiles ? [{ label: 'Pictures and files', count: p.destination.uploadFiles }] : []) : [],
      },
      figures,
      files: { found: p.files.count, references: p.files.references ?? 0, missing: p.files.missing ?? 0, damaged: p.files.corrupt ?? 0, refused: p.files.rejected ?? 0, megabytes: Math.round(p.files.bytes / 1048576) },
      transformations: p.transformations.map((t) => ({ id: t.id, title: TRANSFORM_TEXT[t.id]?.[0] ?? t.id, text: TRANSFORM_TEXT[t.id]?.[1] ?? t.description })),
      exclusions: [
        ...p.exclusions.columns.filter((x) => !(x.table === 'tenants')).map((x) => ({ what: `${x.table}.${x.column}`, why: x.reason })),
        ...p.exclusions.tables.filter((t) => t.rows > 0).map((t) => ({ what: t.name, why: t.reason, rows: t.rows })),
        ...p.exclusions.files.map((f) => ({ what: `${f.count} file(s) of ${f.feature}`, why: f.reason })),
      ],
      users: p.users.map((u) => ({ username: u.username, name: u.name, role: u.role, willBecome: u.willBecome, renamed: !!u.collidesWith })),
      sourceAnomalies: p.anomalies.map((a) => ({ code: a.code, title: ANOMALY_TITLE[a.code] ?? a.description, count: a.count, note: 'Carried exactly as it is in the old shop. The restore does not change it.' })),
      blockers,
      timezoneNote: p.timezone.rule,
    };
  }

  // ---- restore ------------------------------------------------------------------------------------------------------------------------------

  async startRestore(ref: FileRef, passphrase: unknown, decisions: RestoreDecisions, confirm: { password?: string; shopName?: string }, who: { userId: string; tenantId: string }, bcryptCompare: (plain: string, hash: string) => Promise<boolean>): Promise<JobView> {
    const file = this.resolve(ref);
    const pass = typeof passphrase === 'string' ? passphrase : undefined;
    // the owner's password is checked here, before anything starts
    const db = getDatabaseService();
    const u = (await db.query('SELECT password FROM users WHERE id = $1 AND tenant_id = $2', [who.userId, who.tenantId]))[0];
    if (!u?.password || !(await bcryptCompare(String(confirm.password ?? ''), u.password))) throw new FullBackupError(403, 'BAD_PASSWORD', 'The owner password is not correct.');
    // a quick look at the kind decides the path (and re-checks the passphrase before a long job starts)
    const reader = await openBackup(file, pass ? { passphrase: pass } : {});
    let kind: Manifest['kind'];
    try { kind = (await reader.manifest()).kind; } finally { await reader.close().catch(() => undefined); }
    // a restore REPLACES the shop it runs in: when the shop holds business data the owner must have confirmed that, naming the shop
    let replacing = kind === 'database';
    if (kind === 'shop') {
      const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await c.connect();
      try { replacing = !!(await inspectDestination(async (sql, p) => (await c.query(sql, p)).rows, uploadsRoot())).facts?.hasBusinessData; } finally { await c.end().catch(() => undefined); }
    }
    if (replacing) {
      if (kind === 'shop' && !decisions.acknowledgeReplace) throw new FullBackupError(400, 'REPLACE_NOT_CONFIRMED', 'This shop already holds business data. Confirm that the backup replaces it.');
      const t = (await db.query("SELECT COALESCE(NULLIF(company_name, ''), name) AS n, name FROM tenants WHERE id = $1", [who.tenantId]))[0];
      const typed = String(confirm.shopName ?? '').trim().toLowerCase();
      if (!t || (typed !== String(t.n).trim().toLowerCase() && typed !== String(t.name).trim().toLowerCase())) throw new FullBackupError(400, 'SHOP_NAME_MISMATCH', 'Type the shop name exactly to confirm.');
    }
    return this.startJob('restore', async (set) => {
      const result = kind === 'database' ? await this.restoreDatabase(file, pass, set) : await this.restoreShop(file, pass, decisions, who, set);
      // the uploaded working copy has done its job (the owner's original file is untouched)
      if (ref.kind === 'upload') this.discardUpload(ref.id);
      return result;
    });
  }

  private async restoreDatabase(file: string, pass: string | undefined, set: (s: string) => void) {
    const bs = getBackupService();
    set('Checking the file and unpacking it…');
    const imp = await bs.importFull(file, pass);
    set('Making a safety backup of the current data, then restoring…');
    const r = await bs.restoreBackup(imp.filename);
    resetStorageTimezone();
    await ensureStorageTimezone();
    return { kind: 'database', preRestoreBackup: r.preRestore, pictures: r.pictures, importedAs: imp.filename, reload: true };
  }

  private async restoreShop(file: string, pass: string | undefined, decisions: RestoreDecisions, who: { userId: string; tenantId: string }, set: (s: string) => void) {
    // uat.31 R-6: a whole-shop restore stages into an up-to-date database; on half-restored data use the backups list.
    if (restoreIncomplete()) {
      throw new BackupError(409, 'RESTORE_INCOMPLETE_USE_LIST', 'The last restore did not finish, so this kind of backup cannot be restored now. Restore the safety backup, or another good backup, from the Backups list first; then this backup can be restored.');
    }
    const env = { ...this.env(true, (m) => set(m.trim())), actor: { id: who.userId } };
    let staged: Awaited<ReturnType<typeof stageRestore>> | null = null;
    let outcome: RestoreOutcome | null = null;
    // The shop pauses for the whole sequence: what the safety backup holds must be exactly what is replaced (nothing can be sold in between).
    maintenance.active = true;
    maintenance.reason = 'Restoring a backup';
    maintenance.since = new Date().toISOString();
    try {
      // 1 safety backup of the current shop (it appears in Backup History as "Pre-restore safety backup")
      set('Making a safety backup of the current shop…');
      const safety = await getBackupService().createBackup('pre-restore').catch((e: any) => { throw safetyBackupError(e); }); // review G-9
      env.preRestoreBackup = async () => ({ filename: safety.filename });
      // 2 stage + validate + reconcile the incoming backup in a private work area (the shop is untouched)
      set('Checking the file and loading it into a private work area…');
      staged = await stageRestore(env, file, pass, decisions);
      set(`Checked ${staged.report.rowsLoaded.toLocaleString()} rows and ${staged.report.filesVerified.toLocaleString()} files; every control total matches. Replacing the current shop…`);
      // 3 atomic replacement, then the final reconciliation
      outcome = await activateRestore(env, staged);
      clearRestoreIncomplete(); // uat.29 R-1: the whole shop was replaced and reconciled
      set('Restored. Checking the result again…');
    } finally {
      maintenance.active = false;
      maintenance.reason = '';
      if (staged && !outcome) await discardStaging(env, staged).catch(() => undefined);
    }
    // every screen must now resolve its business context again (branch, terminal, offline catalogue copy)
    bumpDataEpoch('shop-restore');
    // the process reads stored times in the restored shop's zone from now on
    resetStorageTimezone();
    await ensureStorageTimezone();
    const r = outcome!.report;
    return {
      kind: 'shop', restoreId: outcome!.restoreId, ok: r.ok, preRestoreBackup: outcome!.preRestoreBackup, reload: true,
      summary: {
        controlsCompared: r.controls.compared, controlDifferences: r.controls.differences.length, expectedDifferences: r.controls.expectedDifferences,
        files: r.files, timezone: r.timezone, transformations: r.transformations, integrity: r.integrity, replaced: r.seedReplacement.replaced,
        startedAt: r.startedAt, committedAt: r.committedAt, tables: r.tables, users: r.users,
      },
    };
  }

  /** At start-up: finish or undo a restore that was interrupted (decided by the commit marker in the database). */
  async recoverAtStartup(): Promise<void> {
    try {
      const provisioned = (await getDatabaseService().query("SELECT 1 FROM information_schema.tables WHERE table_name = 'restore_records'")).length > 0;
      if (!provisioned || !fs.existsSync(path.join(process.cwd(), 'restore'))) return;
      const r = await recoverRestores(this.env(false));
      if (r.rolledForward.length) bumpDataEpoch('restore-recovered');
      if (!r.nothingToDo) console.log(`🛟 Interrupted restore recovered: rolled back ${r.rolledBack.length}, completed ${r.rolledForward.length}`);
    } catch (e) {
      console.error('⚠️ Restore recovery check failed:', e instanceof Error ? e.message : e);
    }
  }
}

let instance: FullBackupService | null = null;
export function getFullBackupService(): FullBackupService {
  if (!instance) instance = new FullBackupService();
  return instance;
}
