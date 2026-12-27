/**
 * Backup and restore (WP-12). Simple and the Network Main PC only (Cloud has Data Export instead, brief D20).
 *
 * PostgreSQL:
 *  - `pg_dump -Fc` to <backups>/myshop_<shop>_<YYYYMMDD-HHmmss>_<appVersion>_<kind>.dump with a sidecar .json
 *    { sha256, sizeBytes, appVersion, schemaVersion, createdAt, kind, rowCounts, tables, verified }.
 *  - Verified = `pg_restore --list` reads it and every table of the database is in it; only then is it a backup.
 *    A dump that fails verification is kept as .failed for inspection.
 *  - One backup at a time (in-process queue + lock file). Retention after each success (./backup/retention.ts).
 *  - Optional second copy (USB / share): copied with its sidecar and checked by SHA-256; a missing folder is a
 *    warning, never a failure.
 *  - Restore: only a verified backup whose SHA-256 still matches; never one from a newer app (schema); always after a
 *    pre-restore backup; one transaction (`pg_restore --single-transaction --clean`), so a failure changes nothing;
 *    then migrations bring an older backup up to date. While it runs the API answers 503 MAINTENANCE.
 *  - 1.2.9-uat: every backup also carries the product pictures (<dump>.pictures/, see backup/pictures.ts). A restore puts the database AND the
 *    pictures back, after checking every picture against the backup's own list.
 *  - Older plain-SQL backups (myshop-backup-*.sql) are listed and restorable (psql, one transaction, stop on error).
 * SQLite (development only): file copy, as before.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { getDatabaseService, closeAndResetDatabase, resetStorageTimezone } from './databaseService.js';
import { bumpDataEpoch } from './dataEpoch.js';
import { planRetention, type BackupKind, type RetentionItem } from './backup/retention.js';
import { picturesDirOf, restorePictures, snapshotPictures, verifyPictures, copyPicturesDir, newestPicturesDir, type PictureSummary } from './backup/pictures.js';

/**
 * A PostgreSQL client tool: the bundled one when the desktop runtime sets PG_BIN_DIR (WP-03: resources/pgsql/bin, so a
 * shop PC needs no PostgreSQL on PATH), otherwise the one on PATH (dev, cloud).
 */
export function pgTool(name: 'pg_dump' | 'psql' | 'pg_restore'): string {
  const dir = process.env.PG_BIN_DIR?.trim();
  if (dir) {
    const exe = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    if (fs.existsSync(exe)) return exe;
  }
  return name;
}

const LEGACY_PREFIX = 'myshop-backup-';
const DUMP_RE = /^myshop_[a-z0-9-]+_\d{8}-\d{6}_[0-9A-Za-z.-]+_(auto|manual|pre-upgrade|pre-restore|pre-migration)\.dump$/;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getBackupDir(): string {
  const dir = process.env.BACKUP_DIR || path.join(process.cwd(), 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.resolve(dir);
}

const stamp = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function isSafeFilename(name: string): boolean {
  return path.basename(name) === name && !name.includes('..') && (DUMP_RE.test(name) || (name.startsWith(LEGACY_PREFIX) && /\.(sql|db)$/.test(name)));
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function run(tool: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(tool, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.on('error', (err) => resolve({ code: 1, stdout, stderr: String(err.message) }));
  });
}

/** Highest migration number this app ships (e.g. 103). A backup from a higher number comes from a newer app. */
export function appSchemaVersion(): number {
  for (const dir of [path.resolve(__dirname, '../migrations'), path.resolve(__dirname, '../../migrations')]) {
    if (!fs.existsSync(dir)) continue;
    const nums = fs.readdirSync(dir).map((f) => /^(\d{3})-.*\.sql$/.exec(f)?.[1]).filter(Boolean).map(Number);
    if (nums.length) return Math.max(...nums);
  }
  return 0;
}

export interface BackupSidecar {
  sha256: string;
  sizeBytes: number;
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  kind: BackupKind;
  rowCounts: Record<string, number>;
  tables: number;
  verified: boolean;
  shop?: string;
  /** The product pictures that were copied with this dump; absent in backups made before 1.2.9-uat. */
  pictures?: PictureSummary;
}

export interface BackupEntry {
  id: string;
  filename: string;
  createdAt: string;
  sizeInBytes: number;
  kind: BackupKind | 'legacy';
  appVersion: string | null;
  schemaVersion: number | null;
  verified: boolean;
  rowCounts: Record<string, number> | null;
  /** Number of product pictures kept with this backup; null = an older backup that has none. */
  pictures: number | null;
  location: 'this-pc';
  secondCopy: boolean;
}

export interface BackupSettings {
  dailyTime: string;
  secondFolder: string | null;
  keepSecond: number;
}

/** State shared with the maintenance middleware: while a restore runs, the API answers 503 MAINTENANCE. */
export const maintenance = { active: false, reason: '', since: '' };

/**
 * uat.29 R-1: a restore that ended RESTORE_INCOMPLETE leaves this marker beside the backups. It survives a restart; while it
 * is there the API refuses every change except signing in and backup/restore (api/app.ts), and /api/health reports it so every
 * screen shows the critical warning. Only a restore that completes removes it.
 */
export interface RestoreIncomplete { safetyBackup: string; since: string; /** uat.31: written before a restore changes data */ inProgress?: boolean }
/**
 * Review H-8 / H-9: two copies, computed without creating or touching the backup folder. The second copy lives in the
 * folder MyShop was started in, taken once at start-up so it never moves: an installed MyShop starts the API in its data
 * folder (%ProgramData%\MyShop, electron/runtime apiProcess.js and the Windows task), which is writable and kept by
 * updates. The program folder itself (resources\server) is not used: it is read-only for the shop and replaced on update.
 */
const MARKER_NAME = '.restore-incomplete.json';
const MARKER_HOME = process.cwd();
const incompleteFiles = () => [path.join(path.resolve(process.env.BACKUP_DIR || path.join(MARKER_HOME, 'backups')), MARKER_NAME), path.join(MARKER_HOME, MARKER_NAME)];
/** Review H-2: this process stays locked even when no marker file could be written. */
let incompleteHere: RestoreIncomplete | null = null;
const at = (iso: unknown) => { const t = Date.parse(String(iso ?? '')); return Number.isFinite(t) ? t : NaN; };
export function restoreIncomplete(): RestoreIncomplete | null {
  if (incompleteHere) return incompleteHere;
  // Every reachable copy is read. A copy holds a lock ({safetyBackup, since}) or the time the last lock was lifted
  // ({clearedAt}). The latest event wins (review H-9): a lock copy left in a folder that was unreachable when a restore
  // completed is older than that clearing, so it never locks a healthy shop again. An absent or unreachable copy is
  // skipped; a damaged one counts as a lock at its file time.
  let lock: (RestoreIncomplete & { t: number }) | null = null;
  let cleared = -Infinity;
  for (const f of incompleteFiles()) {
    let text: string;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    let v: any = null;
    try { v = JSON.parse(text); } catch { v = null; }
    if (v && v.clearedAt !== undefined && v.safetyBackup === undefined) {
      const t = at(v.clearedAt);
      if (Number.isFinite(t)) { cleared = Math.max(cleared, t); continue; }
    }
    let t = v ? at(v.since) : NaN;
    if (!Number.isFinite(t)) { try { t = fs.statSync(f).mtimeMs; } catch { t = Date.now(); } }
    if (!lock || t > lock.t) lock = { safetyBackup: String(v?.safetyBackup ?? ''), since: String(v?.since ?? ''), t, ...(v?.inProgress ? { inProgress: true } : {}) };
  }
  if (!lock || lock.t < cleared) return null; // a tie stays locked
  return { safetyBackup: lock.safetyBackup, since: lock.since, ...(lock.inProgress ? { inProgress: true } : {}) };
}
/** Writes the lock to both copies (and this process); returns how many copies are on disk. */
function writeMarker(m: RestoreIncomplete): number {
  incompleteHere = m;
  let kept = 0;
  for (const f of incompleteFiles()) { // both copies (review H-8): either one keeps the shop locked after a restart
    try { fs.writeFileSync(f, JSON.stringify(m)); kept++; }
    catch (e: any) { console.error(`[backup] could not record the restore lock in ${f}:`, e?.message ?? e); }
  }
  return kept;
}
export function markRestoreIncomplete(safetyBackup: string): void {
  if (!writeMarker({ safetyBackup, since: new Date().toISOString() })) {
    console.error('[backup] the incomplete restore is recorded in memory only: MyShop stays locked until it is restarted or a restore completes');
  }
}
/**
 * uat.31 R-6: written before a restore changes any data, naming the safety backup just made (and checked readable). A crash
 * from here on restarts the shop locked instead of running the update on half-restored data. Returns false when no copy
 * could be written to disk: the restore must then not start.
 */
export function markRestoreInProgress(safetyBackup: string): boolean {
  return writeMarker({ safetyBackup, since: new Date().toISOString(), inProgress: true }) > 0;
}
/** uat.31: after a restore that changed nothing (or was undone), the lock state from before it comes back exactly. */
export function restoreLockState(before: RestoreIncomplete | null): void {
  if (before) writeMarker({ ...before, since: new Date().toISOString() });
  else clearRestoreIncomplete();
}
export function clearRestoreIncomplete(): void {
  incompleteHere = null;
  const clearedAt = new Date().toISOString();
  for (const f of incompleteFiles()) {
    // review H-9: the clearing time is written to every copy that can be written, so an older lock copy that comes back loses
    try { fs.writeFileSync(f, JSON.stringify({ clearedAt })); }
    catch (e: any) { console.error(`[backup] could not record that the restore lock was lifted in ${f}:`, e?.message ?? e); }
  }
}
/** Middleware under /api (offline editions): reads pass, signing in and backup/restore pass, every other change is refused. */
export function restoreIncompleteGuard(req: { method: string; path: string }, res: any, next: () => void): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path.startsWith('/auth/') || req.path.startsWith('/shop/data/backups') || req.path.startsWith('/shop/data/full-backup/')) return next();
  const inc = restoreIncomplete();
  if (!inc) return next();
  res.status(423).json({
    error: inc.inProgress
      ? `A restore was interrupted before it finished, so the shop may not be complete and nothing can be changed. Restore the safety backup${inc.safetyBackup ? ` ${inc.safetyBackup}` : ''}, or any good backup, in Settings › Backup & restore: that clears this. Or contact MyShop support.`
      : `The last restore did not finish, so the shop is not safe to use and nothing can be changed. Restore the safety backup${inc.safetyBackup ? ` ${inc.safetyBackup}` : ''}, or any good backup, in Settings › Backup & restore: that clears this. Or contact MyShop support.`,
    code: 'RESTORE_INCOMPLETE', safetyBackup: inc.safetyBackup,
  });
}

/** uat.28 retest: restore messages name what to do; the database's own words are written to the log only. */
const LOG_HINT = 'The technical details are in the MyShop log.';

/**
 * Review G-5 / G-9: the safety backup made before every restore failed, so nothing was restored. Plain words; the
 * database's text goes to the log. A 4xx (for example another backup is running) keeps its own plain answer.
 */
export function safetyBackupError(e: any): Error {
  if (e instanceof BackupError && e.status < 500) return e;
  console.error('[backup] safety backup before restore failed:', e?.message ?? e);
  return new BackupError(500, 'SAFETY_BACKUP_FAILED', `MyShop could not make the safety backup it always makes before a restore, so nothing was restored and the shop is unchanged. Check that the backup folder has free space and can be written to, then try again. ${LOG_HINT}`);
}

export class BackupError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/**
 * Review E-4: pg_restore's script goes straight into psql's input. psql runs it after `prologue` (which opens the
 * transaction) and gets COMMIT only when pg_restore has exited 0; otherwise its input simply ends, psql disconnects
 * and PostgreSQL rolls the open transaction back. ON_ERROR_STOP makes any SQL error end psql the same way.
 */
function streamRestore(producer: string, producerArgs: string[], consumer: string, consumerArgs: string[], prologue: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', pCode: number | null = null, cCode: number | null = null, settled = false;
    const finish = () => {
      if (settled || pCode === null || cCode === null) return;
      settled = true;
      resolve({ code: cCode !== 0 ? cCode : pCode, stdout, stderr });
    };
    const consumerProc = spawn(consumer, consumerArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const producerProc = spawn(producer, producerArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    consumerProc.stdin!.on('error', () => { /* psql stopped early (an SQL error); its exit code says why */ });
    consumerProc.stdout!.on('data', (d) => { stdout += d.toString(); });
    consumerProc.stderr!.on('data', (d) => { stderr += d.toString(); });
    producerProc.stderr!.on('data', (d) => { stderr += d.toString(); });
    consumerProc.stdin!.write(prologue);
    producerProc.stdout!.pipe(consumerProc.stdin!, { end: false });
    producerProc.on('close', (code) => {
      pCode = code ?? 1;
      if (pCode === 0 && consumerProc.exitCode === null) consumerProc.stdin!.end('\nCOMMIT;\n');
      else consumerProc.stdin!.end();
      finish();
    });
    consumerProc.on('close', (code) => {
      cCode = code ?? 1;
      if (pCode === null) producerProc.kill();
      finish();
    });
    producerProc.on('error', (err) => { stderr += String(err.message); pCode = 1; consumerProc.stdin!.end(); finish(); });
    consumerProc.on('error', (err) => { stderr += String(err.message); cCode = 1; producerProc.kill(); finish(); });
  });
}

// Hybrid relies on explicit schema, relation, column and function grants. The
// shop role owns these objects. Never apply foreign grants just because an
// archive is readable. Compare with the fresh, local pre-restore archive first.
const hybridMismatch = () => new BackupError(409, 'HYBRID_BACKUP_ACCESS',
  'The backup does not match this Hybrid installation’s ownership and permissions. Nothing was restored. Use the matching verified recovery backup.');

async function hybridAccessPlan(file: string): Promise<string | null> {
  const toc = await run(pgTool('pg_restore'), ['--list', file]);
  if (toc.code !== 0) {
    // uat.29 run: a file that cannot be read at all (cut short, damaged) is said in plain words, before anything changes;
    // it is not a Hybrid access question.
    console.error('[backup] the backup file cannot be read:', (toc.stderr || '').trim().slice(-300));
    throw new BackupError(409, 'DAMAGED', 'This backup file cannot be read: it is incomplete or damaged, so it cannot be restored. Nothing was changed. Choose another backup.');
  }
  const entries = toc.stdout.split(/\r?\n/).filter(line => /^\d+;/.test(line));
  const schema = entries.find(line => / SCHEMA - hybrid /.test(line));
  if (!schema) {
    if (entries.some(line => / TABLE hybrid /.test(line))) throw hybridMismatch();
    return null;
  }
  const owners = entries.filter(line => / SCHEMA - hybrid | (?:TABLE|SEQUENCE|FUNCTION|VIEW) hybrid /.test(line))
    .map(line => line.replace(/^\d+; \d+ \d+ /, '')).sort();
  const grants = entries.filter(line => / (?:DEFAULT )?ACL /.test(line));
  if (!grants.some(line => / ACL - SCHEMA hybrid /.test(line)) ||
      !grants.some(line => / ACL hybrid TABLE site /.test(line))) throw hybridMismatch();

  // Extract only the archive permission statements, never execute this output.
  // PostgreSQL emits a unique psql restriction key for each script.
  const list = path.join(getBackupDir(), crypto.randomUUID() + '.toc');
  fs.writeFileSync(list, grants.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
  try {
    const result = await run(pgTool('pg_restore'), ['--no-owner', '--use-list', list, '--file=-', file]);
    if (result.code !== 0) throw hybridMismatch();
    const statements = result.stdout.split(/\r?\n/).filter(line => line && !line.startsWith('--') && !/^\\(?:un)?restrict /.test(line));
    // PostgreSQL may reorder grants to different roles after a revoke/grant
    // or a restore. Keep the sequence for each recipient intact.
    const perRole = new Map<string, string[]>();
    for (const statement of statements) {
      const recipient = statement.match(/^GRANT .+ TO ([a-zA-Z0-9_]+);$|^REVOKE .+ FROM ([a-zA-Z0-9_]+);$/);
      const key = recipient?.[1] || recipient?.[2] || '';
      if (!perRole.has(key)) perRole.set(key, []);
      perRole.get(key)!.push(statement);
    }
    if (!statements.some(line => /^GRANT USAGE ON SCHEMA hybrid TO hybrid_worker;/.test(line))) throw hybridMismatch();
    return JSON.stringify([owners, [...perRole].sort(([a], [b]) => a.localeCompare(b))]);
  } finally {
    fs.unlinkSync(list);
  }
}

export class BackupService {
  private queue: Promise<unknown> = Promise.resolve();
  private lastSecondCopyWarning: string | null = null;

  private get db() {
    return getDatabaseService();
  }
  private get type(): 'postgres' | 'sqlite' {
    return this.db.getType();
  }
  private get connectionString(): string {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    return url;
  }
  private appVersion(): string {
    return (process.env.MYSHOP_APP_VERSION || '0.0.0').replace(/[^0-9A-Za-z.-]/g, '');
  }

  /** One backup/restore at a time in this process (the scheduler, "Back up now" and the installer never overlap). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private withLockFile<T>(fn: () => Promise<T>): Promise<T> {
    const lock = path.join(getBackupDir(), '.backup.lock');
    try {
      const st = fs.statSync(lock);
      if (Date.now() - st.mtimeMs < 30 * 60_000) throw new BackupError(409, 'BACKUP_RUNNING', 'A backup is already running. Try again in a minute.');
      fs.rmSync(lock, { force: true });
    } catch (e) {
      if (e instanceof BackupError) throw e;
    }
    fs.writeFileSync(lock, String(process.pid));
    return fn().finally(() => fs.rmSync(lock, { force: true }));
  }

  async getSettings(): Promise<BackupSettings> {
    try {
      const r = await this.db.query('SELECT daily_time, second_folder, keep_second FROM backup_settings WHERE id = 1');
      if (r[0]) return { dailyTime: r[0].daily_time, secondFolder: r[0].second_folder || null, keepSecond: Number(r[0].keep_second) || 14 };
    } catch { /* table not migrated yet */ }
    return { dailyTime: '23:30', secondFolder: null, keepSecond: 14 };
  }

  async saveSettings(patch: Partial<BackupSettings>, userId: string | null): Promise<BackupSettings> {
    const cur = await this.getSettings();
    const next = { ...cur, ...patch };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(next.dailyTime)) throw new BackupError(400, 'BAD_TIME', 'Choose a time like 23:30.');
    if (next.secondFolder) {
      next.secondFolder = next.secondFolder.trim();
      if (!path.isAbsolute(next.secondFolder)) throw new BackupError(400, 'BAD_FOLDER', 'Choose a full folder path, for example E:\\MyShop Backups.');
      if (path.resolve(next.secondFolder).toLowerCase().startsWith(getBackupDir().toLowerCase())) {
        throw new BackupError(400, 'BAD_FOLDER', 'The second copy must be in another place (a USB drive or another disk).');
      }
    } else next.secondFolder = null;
    next.keepSecond = Math.min(365, Math.max(3, Math.round(Number(next.keepSecond) || 14)));
    await this.db.execute(
      `UPDATE backup_settings SET daily_time = $1, second_folder = $2, keep_second = $3, updated_at = NOW(), updated_by = $4 WHERE id = 1`,
      [next.dailyTime, next.secondFolder, next.keepSecond, userId]
    );
    return next;
  }

  private async shopSlug(): Promise<string> {
    try {
      const r = await this.db.query('SELECT COALESCE(NULLIF(company_name, \'\'), name) AS n FROM tenants ORDER BY created_at ASC LIMIT 1');
      const s = String(r[0]?.n || 'shop').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
      return s || 'shop';
    } catch {
      return 'shop';
    }
  }

  /** The name the owner types to confirm a restore (the server checks the same). */
  private async shopName(): Promise<string | null> {
    try {
      const r = await this.db.query("SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants ORDER BY created_at ASC LIMIT 1");
      return r[0]?.n ?? null;
    } catch {
      return null;
    }
  }

  private async liveTables(): Promise<string[]> {
    const r = await this.db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
    return r.map((x: any) => x.tablename);
  }

  private async rowCounts(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [label, table] of [['sales', 'shop_sales'], ['products', 'shop_products'], ['khataEntries', 'khata_ledger'], ['customers', 'contacts']] as const) {
      try {
        const r = await this.db.query(`SELECT count(*)::int AS n FROM ${table}`);
        out[label] = Number(r[0]?.n ?? 0);
      } catch { /* table not present in this schema */ }
    }
    return out;
  }

  /** Create a verified backup. `kind` = manual (Back up now), auto (schedule), pre-upgrade, pre-restore. */
  async createBackup(kind: BackupKind = 'manual'): Promise<{ filename: string; createdAt: string; sizeInBytes: number; kind: BackupKind; secondCopy: string | null }> {
    return this.exclusive(() => this.withLockFile(() => this.createBackupNow(kind)));
  }

  private async createBackupNow(kind: BackupKind) {
    const dir = getBackupDir();
    if (this.type === 'sqlite') {
      const dbPath = path.resolve(this.connectionString.replace(/^sqlite:\/\//i, '').trim());
      const filename = `${LEGACY_PREFIX}${stamp()}.db`;
      fs.copyFileSync(dbPath, path.join(dir, filename));
      return { filename, createdAt: new Date().toISOString(), sizeInBytes: fs.statSync(path.join(dir, filename)).size, kind, secondCopy: null };
    }
    const createdAt = new Date();
    const filename = `myshop_${await this.shopSlug()}_${stamp(createdAt)}_${this.appVersion()}_${kind}.dump`;
    const file = path.join(dir, filename);
    const tables = await this.liveTables();
    const rowCounts = await this.rowCounts();
    const schemaVersion = await this.dbSchemaVersion();
    const [scope] = await this.db.query(`SELECT to_regnamespace('hybrid') IS NOT NULL AS paired,
      EXISTS(SELECT FROM pg_namespace n WHERE n.nspname='hybrid' AND (
        n.nspowner <> current_user::regrole OR
        EXISTS(SELECT FROM pg_class c WHERE c.relnamespace=n.oid AND c.relowner <> current_user::regrole) OR
        EXISTS(SELECT FROM pg_proc p WHERE p.pronamespace=n.oid AND p.proowner <> current_user::regrole)
      )) AS foreign_owner`);
    if (scope.foreign_owner) throw hybridMismatch();
    const dump = await run(pgTool('pg_dump'), ['-d', this.connectionString, '-Fc', '--no-owner',
      ...(scope.paired ? [] : ['--no-acl']), '-f', file]);
    const fail = (why: string): never => {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.failed`);
      throw new BackupError(500, 'BACKUP_FAILED', `The backup was not made: ${why}`);
    };
    if (dump.code !== 0) fail((dump.stderr || `pg_dump exited with code ${dump.code}`).trim().slice(0, 300));
    const list = await run(pgTool('pg_restore'), ['--list', file]);
    if (list.code !== 0) fail('the file could not be read back');
    const inDump = new Set(list.stdout.split(/\r?\n/).filter((l) => / TABLE public /.test(l)).map((l) => l.split(/ TABLE public /)[1].split(' ')[0]));
    const missing = tables.filter((t) => !inDump.has(t));
    if (missing.length) fail(`${missing.length} table(s) missing from the file (${missing.slice(0, 3).join(', ')})`);
    // The pictures go with the dump. A backup that cannot keep them is not a backup (the database alone would restore items without pictures).
    let pictures: PictureSummary;
    try {
      pictures = await snapshotPictures(picturesDirOf(file), { reuseFrom: newestPicturesDir(dir) });
    } catch (e: any) {
      fs.rmSync(picturesDirOf(file), { recursive: true, force: true });
      return fail(`the product pictures could not be copied (${String(e?.message ?? e).slice(0, 160)})`);
    }
    const sizeBytes = fs.statSync(file).size;
    const sidecar: BackupSidecar = {
      sha256: await sha256File(file), sizeBytes, appVersion: this.appVersion(), schemaVersion, createdAt: createdAt.toISOString(),
      kind, rowCounts, tables: tables.length, verified: true, shop: await this.shopSlug(), pictures,
    };
    fs.writeFileSync(`${file}.json`, JSON.stringify(sidecar, null, 2));
    const secondCopy = await this.copyToSecond(file, sidecar).catch((e) => { this.lastSecondCopyWarning = e.message; return null; });
    await this.applyRetention().catch(() => undefined);
    return { filename, createdAt: sidecar.createdAt, sizeInBytes: sizeBytes, kind, secondCopy };
  }

  /**
   * FB-3: write a verified backup of this shop as one encrypted `.myshopbackup` (payload kind "database"): the dump, its record and every uploaded file.
   * `filename` is an existing verified backup in the backup folder; it is never altered.
   */
  async exportFull(filename: string, outPath: string, passphrase: string): Promise<{ outPath: string; bytes: number; contentHash: string; files: number }> {
    if (this.type === 'sqlite') throw new BackupError(400, 'NOT_SUPPORTED', 'The full backup file needs the PostgreSQL edition.');
    if (!isSafeFilename(filename)) throw new BackupError(400, 'BAD_NAME', 'Invalid backup name.');
    const dump = path.join(getBackupDir(), filename);
    if (!fs.existsSync(dump)) throw new BackupError(404, 'NOT_FOUND', 'Backup file not found.');
    const { packDatabaseBackup, DatabaseBackupError } = await import('./backup/full/databaseBackup.js');
    const { getStorageTimezone } = await import('../utils/storageTime.js');
    const { normalizeShopTimezone } = await import('../utils/shopTimezone.js');
    const shop = (await this.db.query('SELECT id, name, company_name, slug, timezone FROM tenants ORDER BY created_at ASC LIMIT 1'))[0];
    if (!shop) throw new BackupError(409, 'NO_SHOP', 'This installation has no shop to export.');
    const migs = (await this.db.query('SELECT name FROM schema_migrations ORDER BY name')).map((x: any) => String(x.name));
    const level = Math.max(0, ...migs.map((n: string) => Number(/^(\d{3})-/.exec(n)?.[1] ?? 0)));
    try {
      const r = await packDatabaseBackup({
        dumpFile: dump, outPath, passphrase,
        source: { edition: process.env.MYSHOP_EDITION === 'network' ? 'network' : 'simple', appVersion: this.appVersion() },
        shop: { id: shop.id, name: shop.name, companyName: shop.company_name ?? null, slug: shop.slug ?? null },
        storageZone: getStorageTimezone(), businessZone: normalizeShopTimezone(shop.timezone), businessZoneRaw: shop.timezone ?? null,
        schema: { migrationLevel: level, migrationCount: migs.length, migrationNamesHash: crypto.createHash('sha256').update(migs.join('\n')).digest('hex') },
        toolVersion: this.appVersion(),
      });
      return { outPath: r.outPath, bytes: r.bytes, contentHash: r.contentHash, files: r.files };
    } catch (e: any) {
      if (e instanceof DatabaseBackupError) throw new BackupError(409, e.code, e.message);
      throw e;
    }
  }

  /**
   * FB-3: check a `.myshopbackup` of kind "database" end to end and put it in the backup folder as an ordinary verified backup. Nothing is restored
   * here: the caller restores the returned `filename` with `restoreBackup`, which makes the pre-restore backup and does everything else as usual.
   */
  async importFull(file: string, passphrase: string | undefined): Promise<{ filename: string; files: number }> {
    if (this.type === 'sqlite') throw new BackupError(400, 'NOT_SUPPORTED', 'The full backup file needs the PostgreSQL edition.');
    const { unpackDatabaseBackup, DatabaseBackupError } = await import('./backup/full/databaseBackup.js');
    return this.exclusive(async () => {
      try {
        const r = await unpackDatabaseBackup(file, passphrase, getBackupDir());
        return { filename: r.filename, files: r.files };
      } catch (e: any) {
        if (e instanceof DatabaseBackupError) throw new BackupError(409, e.code, e.message);
        if (e?.name === 'BackupError' && e.code) throw new BackupError(409, e.code, e.message);
        throw e;
      }
    });
  }

  private async dbSchemaVersion(): Promise<number> {
    try {
      const r = await this.db.query('SELECT name FROM schema_migrations');
      return Math.max(0, ...r.map((x: any) => Number(/^(\d{3})-/.exec(x.name)?.[1] ?? 0)));
    } catch {
      return 0;
    }
  }

  private readSidecar(file: string): BackupSidecar | null {
    try { return JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')); } catch { return null; }
  }

  /** Copy a verified backup (and its sidecar) to the second folder and check the copy's SHA-256. */
  private async copyToSecond(file: string, sidecar: BackupSidecar): Promise<string | null> {
    const { secondFolder, keepSecond } = await this.getSettings();
    if (!secondFolder) { this.lastSecondCopyWarning = null; return null; }
    if (!fs.existsSync(secondFolder)) {
      throw new Error(`The second copy folder ${secondFolder} is not available (USB drive not plugged in?). The backup on this PC is fine.`);
    }
    const dest = path.join(secondFolder, path.basename(file));
    fs.copyFileSync(file, dest);
    if (sidecar.pictures) {
      copyPicturesDir(picturesDirOf(file), picturesDirOf(dest));
      const pv = await verifyPictures(picturesDirOf(dest), sidecar.pictures.manifestSha256);
      if (!pv.ok) {
        fs.rmSync(dest, { force: true });
        fs.rmSync(picturesDirOf(dest), { recursive: true, force: true });
        throw new Error(`The pictures copied to ${secondFolder} did not match (${pv.problems[0]}; the drive may be failing). The backup on this PC is fine.`);
      }
    }
    fs.writeFileSync(`${dest}.json`, JSON.stringify(sidecar, null, 2));
    if ((await sha256File(dest)) !== sidecar.sha256) {
      fs.rmSync(dest, { force: true });
      throw new Error(`The copy in ${secondFolder} did not match (the drive may be failing). The backup on this PC is fine.`);
    }
    this.lastSecondCopyWarning = null;
    // Retention in the second folder: its own number of copies, the same safety rules.
    if (restoreIncomplete()) return dest; // review M-2: no pruning while locked
    const items = this.scan(secondFolder).map((e) => ({ filename: e.filename, kind: e.kind as BackupKind, createdAt: e.createdAt, verified: e.verified }));
    const del = planRetention(items, new Date(), { keepAuto: keepSecond, keepManual: keepSecond, keepPreRestore: keepSecond, keepPreMigration: keepSecond, preUpgradeDays: 90, failedDays: 7, minVerified: 3 });
    for (const f of del) { fs.rmSync(path.join(secondFolder, f), { force: true }); fs.rmSync(path.join(secondFolder, `${f}.json`), { force: true }); fs.rmSync(picturesDirOf(path.join(secondFolder, f)), { recursive: true, force: true }); }
    return dest;
  }

  private scan(dir: string): (BackupEntry & { failed?: boolean })[] {
    if (!fs.existsSync(dir)) return [];
    const out: (BackupEntry & { failed?: boolean })[] = [];
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (DUMP_RE.test(f)) {
        const sc = this.readSidecar(full);
        let size = 0;
        try { size = fs.statSync(full).size; } catch { continue; }
        out.push({
          id: f, filename: f, createdAt: sc?.createdAt ?? fs.statSync(full).mtime.toISOString(), sizeInBytes: size,
          kind: (sc?.kind ?? (/_([a-z-]+)\.dump$/.exec(f)?.[1] as BackupKind)) || 'manual', appVersion: sc?.appVersion ?? null,
          schemaVersion: sc?.schemaVersion ?? null, verified: !!sc?.verified && sc.sizeBytes === size, rowCounts: sc?.rowCounts ?? null,
          pictures: sc?.pictures ? sc.pictures.count : null, location: 'this-pc', secondCopy: false,
        });
      } else if (f.endsWith('.dump.failed')) {
        out.push({ id: f, filename: f, createdAt: fs.statSync(full).mtime.toISOString(), sizeInBytes: fs.statSync(full).size, kind: 'manual', appVersion: null, schemaVersion: null, verified: false, rowCounts: null, pictures: null, location: 'this-pc', secondCopy: false, failed: true });
      } else if (f.startsWith(LEGACY_PREFIX) && f.endsWith(this.type === 'sqlite' ? '.db' : '.sql')) {
        const st = fs.statSync(full);
        out.push({ id: f, filename: f, createdAt: st.mtime.toISOString(), sizeInBytes: st.size, kind: 'legacy', appVersion: null, schemaVersion: null, verified: false, rowCounts: null, pictures: null, location: 'this-pc', secondCopy: false });
      }
    }
    return out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  private async applyRetention() {
    // review M-2: nothing is pruned while the shop is locked, so repeated recovery attempts never delete the good backup
    if (restoreIncomplete()) return;
    const dir = getBackupDir();
    const items: RetentionItem[] = this.scan(dir).filter((e) => e.kind !== 'legacy').map((e) => ({ filename: e.filename, kind: e.kind as BackupKind, createdAt: e.createdAt, verified: e.verified, failed: e.failed }));
    for (const f of planRetention(items, new Date())) {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, `${f}.json`), { force: true });
      fs.rmSync(picturesDirOf(path.join(dir, f)), { recursive: true, force: true });
    }
  }

  /** Backups on this PC, newest first (failed dumps are not listed; they are kept 7 days for inspection). */
  async listBackups(): Promise<BackupEntry[]> {
    const { secondFolder } = await this.getSettings();
    const second = new Set(secondFolder && fs.existsSync(secondFolder) ? fs.readdirSync(secondFolder) : []);
    return this.scan(getBackupDir()).filter((e) => !e.failed).map(({ failed: _f, ...e }) => ({ ...e, secondCopy: second.has(e.filename) }));
  }

  /** For Settings / status bar / dashboard: the newest verified backup and its age. */
  async status() {
    const list = await this.listBackups();
    const last = list.find((e) => e.verified) ?? null;
    const ageHours = last ? (Date.now() - new Date(last.createdAt).getTime()) / 3_600_000 : null;
    const settings = await this.getSettings();
    const secondPresent = settings.secondFolder ? fs.existsSync(settings.secondFolder) : null;
    return {
      last: last ? { filename: last.filename, createdAt: last.createdAt, sizeInBytes: last.sizeInBytes, kind: last.kind, secondCopy: last.secondCopy } : null,
      ageHours,
      state: ageHours == null ? 'none' : ageHours < 26 ? 'ok' : ageHours < 72 ? 'warn' : 'bad',
      settings,
      secondFolderPresent: secondPresent,
      secondCopyWarning: this.lastSecondCopyWarning,
      folder: getBackupDir(),
      appSchemaVersion: appSchemaVersion(),
      shopName: await this.shopName(),
    };
  }

  /**
   * UAT26 D-1: a backup from an older MyShop (for example 1.2.15) lacks the tables later versions added, and those
   * tables still point at tables the backup replaces (users), so a plain `pg_restore --clean` cannot drop them.
   * In ONE transaction: drop the public tables and views that are not in the backup and the foreign keys between
   * public tables (the backup brings back its own), then run the backup's own clean restore script. The caller then
   * runs the migrations, which add the newer tables and columns exactly as an in-place upgrade does. Any error rolls
   * the whole transaction back, so the shop is unchanged; a pre-restore backup exists anyway.
   * Review E-4: the restore script is streamed from pg_restore straight into psql (no plain-SQL copy of the shop on
   * disk), and the transaction is committed only after pg_restore has finished without error; otherwise psql ends
   * without COMMIT and PostgreSQL rolls everything back.
   * Review E-1: also used to put the pre-restore safety backup back (same schema, so it simply replaces everything).
   */
  private async replaceFromDump(file: string, local: string | null) {
    const toc = await run(pgTool('pg_restore'), ['--list', file]);
    if (toc.code !== 0) return toc;
    const keep = new Set<string>();
    for (const line of toc.stdout.split(/\r?\n/)) {
      const m = /^\d+; \d+ \d+ (?:TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE) public (\S+) /.exec(line);
      if (m) keep.add(m[1]);
    }
    if (!keep.has('users')) return { code: 1, stdout: '', stderr: 'The backup does not contain the shop tables.' };
    const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const prologue = `BEGIN;
DO $myshop_restore$
DECLARE r record; keep text[] := ARRAY[${[...keep].map(literal).join(',')}]::text[];
BEGIN
  FOR r IN SELECT c.conrelid::regclass AS tbl, c.conname FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE c.contype = 'f' AND n.nspname = 'public' LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', r.tbl, r.conname);
  END LOOP;
  FOR r IN SELECT c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
        AND NOT (c.relname = ANY(keep))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') LOOP
    EXECUTE format(CASE r.relkind WHEN 'v' THEN 'DROP VIEW IF EXISTS public.%I CASCADE' WHEN 'm' THEN 'DROP MATERIALIZED VIEW IF EXISTS public.%I CASCADE'
      WHEN 'f' THEN 'DROP FOREIGN TABLE IF EXISTS public.%I CASCADE' ELSE 'DROP TABLE IF EXISTS public.%I CASCADE' END, r.relname);
  END LOOP;
END $myshop_restore$;
`;
    return streamRestore(pgTool('pg_restore'), ['--clean', '--if-exists', '--no-owner', ...(local ? [] : ['--no-acl']), '-f', '-', file],
      pgTool('psql'), ['-d', this.connectionString, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], prologue);
  }

  /**
   * Restore a backup (see the header): verified + unchanged + not from a newer app, pre-restore backup first, one
   * transaction, then migrations. Throws BackupError with a plain reason; on any failure the data is unchanged.
   */
  async restoreBackup(filename: string): Promise<{ preRestore: string | null; pictures: { restored: number; unchanged: number; removed: number } | null }> {
    if (!isSafeFilename(filename)) throw new BackupError(400, 'BAD_NAME', 'Invalid backup name.');
    const file = path.join(getBackupDir(), filename);
    if (!fs.existsSync(file)) throw new BackupError(404, 'NOT_FOUND', 'Backup file not found.');

    if (this.type === 'sqlite') {
      const dbPath = path.resolve(this.connectionString.replace(/^sqlite:\/\//i, '').trim());
      await closeAndResetDatabase();
      fs.copyFileSync(file, dbPath);
      return { preRestore: null, pictures: null };
    }

    const legacy = filename.startsWith(LEGACY_PREFIX);
    let pictureSet: BackupSidecar['pictures'] | undefined;
    let older: { appVersion: string } | null = null;
    if (!legacy) {
      const sc = this.readSidecar(file);
      if (!sc || !sc.verified) throw new BackupError(409, 'NOT_VERIFIED', 'This backup was never verified; it cannot be restored.');
      if ((await sha256File(file)) !== sc.sha256) throw new BackupError(409, 'DAMAGED', 'This backup file has changed since it was made (damaged); it cannot be restored.');
      if (sc.schemaVersion > appSchemaVersion()) {
        throw new BackupError(409, 'NEWER_BACKUP', `This backup comes from a newer MyShop (${sc.appVersion}). Install that version first, then restore.`);
      }
      if (sc.schemaVersion < appSchemaVersion()) older = { appVersion: sc.appVersion && !/^0\.0\.0/.test(String(sc.appVersion)) ? `MyShop ${sc.appVersion}` : 'the MyShop version that made it' };
      // The pictures of this backup must be whole BEFORE anything is changed: the database and the pictures come back together or not at all.
      if (sc.pictures) {
        const pv = await verifyPictures(picturesDirOf(file), sc.pictures.manifestSha256);
        if (!pv.ok) throw new BackupError(409, 'PICTURES_DAMAGED', `The product pictures kept with this backup are damaged (${pv.problems.slice(0, 3).join('; ')}); it cannot be restored. Choose another backup.`);
        pictureSet = sc.pictures;
      }
    }

    return this.exclusive(async () => {
      // Review G-5: the safety backup comes first; if it cannot be made, nothing is restored, said in plain words.
      const pre = await this.withLockFile(() => this.createBackupNow('pre-restore')).catch((e: any) => { throw safetyBackupError(e); });
      maintenance.active = true;
      maintenance.reason = 'Restoring a backup';
      maintenance.since = new Date().toISOString();
      try {
        const local = await hybridAccessPlan(path.join(getBackupDir(), pre.filename)); // also proves the safety backup is readable
        const incoming = legacy ? null : await hybridAccessPlan(file);
        if (incoming !== local) throw hybridMismatch();
        // uat.31 R-6: the lock goes on disk before anything changes; without it, nothing is restored.
        const lockBefore = restoreIncomplete();
        // review M-1: from a shop already locked, the new safety copy holds half-restored data; the lock keeps naming the good one
        const goodBackup = lockBefore?.safetyBackup || pre.filename;
        if (!markRestoreInProgress(goodBackup)) {
          restoreLockState(lockBefore);
          throw new BackupError(500, 'RESTORE_MARKER_FAILED', `MyShop could not record that a restore is starting (the backup folder and the program folder cannot be written), so nothing was restored and the shop is unchanged. Check that the backup folder has free space and can be written to, then try again. ${LOG_HINT}`);
        }
        const r = legacy
          ? await run(pgTool('psql'), ['-d', this.connectionString, '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', file])
          : older
            ? await this.replaceFromDump(file, local)
            : await run(pgTool('pg_restore'), ['-d', this.connectionString, '--clean', '--if-exists', '--single-transaction', '--no-owner', ...(local ? [] : ['--no-acl']), '--exit-on-error', file]);
        if (r.code !== 0) {
          const detail = (r.stderr || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
          console.error('[backup] restore failed:', detail);
          // UAT26 D-1 / uat.28 retest: say what to do in plain words; the database's own words go to the log only.
          restoreLockState(lockBefore); // nothing was changed (one transaction)
          if (older) throw new BackupError(500, 'RESTORE_FAILED', `This backup could not be restored directly, and nothing was changed. You can restore it in ${older.appVersion} and then update that installation to this version. ${LOG_HINT}`);
          throw new BackupError(500, 'RESTORE_FAILED', `The restore did not finish, and nothing was changed. Try another backup, or contact MyShop support. ${LOG_HINT}`);
        }
        // The pool stays open: services keep their DatabaseService instance, and idle connections hold no locks.
        resetStorageTimezone();
        const { runMigrations } = await import('../scripts/run-migrations.js');
        try {
          await runMigrations();
        } catch (e: any) {
          // Review E-1: the restored data could not be brought up to this version. Put the pre-restore safety backup
          // back (made by this version moments ago, so no migration is needed) and say so; never leave a half-updated shop.
          const why = String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
          console.error('[backup] update after restore failed; putting the safety backup back:', why);
          const back = await this.replaceFromDump(path.join(getBackupDir(), pre.filename), local);
          resetStorageTimezone();
          bumpDataEpoch('database-restore');
          if (back.code === 0) {
            await runMigrations().catch((again: any) => console.error('[backup] after putting the safety backup back:', again?.message ?? again));
            restoreLockState(lockBefore); // the shop is as it was before this restore (also a lock it already had)
            throw new BackupError(500, 'RESTORE_UNDONE', `The backup was restored, but it could not be updated to this version of MyShop. MyShop put back the data from before the restore (safety backup ${pre.filename}), so the shop is as it was.${older ? ` You can restore this backup in ${older.appVersion} and then update that installation to this version.` : ''} ${LOG_HINT}`);
          }
          console.error('[backup] putting the safety backup back failed:', (back.stderr || '').trim().slice(-300));
          // Review F-2: two failures in a row; the Backups screen may not open, so support comes first.
          markRestoreIncomplete(goodBackup); // uat.29 R-1: no changes until a restore completes (review M-1: the good backup)
          throw new BackupError(500, 'RESTORE_INCOMPLETE', `The backup was restored, but it could not be updated to this version of MyShop, and putting back the data from before the restore also failed. Do not use the shop until it is fixed: MyShop will not accept sales or other changes until a restore completes. Contact MyShop support and give them the name of the safety backup, ${goodBackup}: it holds the shop as it was before the restore. If Settings › Backup & restore still opens, you can also restore that safety backup, or any good backup, from the Backups list.`);
        }
        bumpDataEpoch('database-restore');
        clearRestoreIncomplete(); // uat.29 R-1: the data is whole and up to date again
        let pictures: { restored: number; unchanged: number; removed: number } | null = null;
        if (pictureSet) {
          try {
            pictures = await restorePictures(picturesDirOf(file));
          } catch (e: any) {
            console.error('[backup] pictures after restore failed:', e?.message ?? e);
            throw new BackupError(500, 'RESTORE_PICTURES_FAILED', `The shop's data was restored, but the product pictures could not be put back. The shop as it was before this restore is saved as the safety backup ${pre.filename}. ${LOG_HINT}`);
          }
        }
        return { preRestore: pre.filename, pictures };
      } finally {
        maintenance.active = false;
        maintenance.reason = '';
      }
    });
  }
}

let _instance: BackupService | null = null;

export function getBackupService(): BackupService {
  if (!_instance) _instance = new BackupService();
  return _instance;
}
