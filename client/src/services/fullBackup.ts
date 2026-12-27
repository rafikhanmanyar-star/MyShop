/**
 * Full Backup & Restore (Settings > Backup & restore). Owner only on the database PC (Simple / Network main PC); Cloud has none of it.
 * This file only talks to the server: the backup file is encrypted with a passphrase the owner types for each action. The passphrase is passed
 * through as an argument and is never kept here, in storage, in a URL or in a log.
 */
import { apiClient } from './apiClient';
import { saveBlob } from './migrationPackage';

export type FileRef = { kind: 'history'; name: string } | { kind: 'upload'; id: string };

export interface FullBackupInfo {
  id: string; filename: string; createdAt: string; sizeInBytes: number; sha256: string; shop: string; appVersion: string; schemaVersion: number;
  files: number; rowCounts: Record<string, number> | null; secondCopy: boolean; encrypted: true;
}
export interface RestoreHistoryRow { restoreId: string; restoredAt: string; sourceShop: string | null; backupCreatedAt: string | null; ok: boolean | null; preRestoreBackup: string | null; sourceSchema: string | null }
export interface SafetyBackup { filename: string; createdAt: string; sizeInBytes: number; appVersion: string | null; verified: boolean }
export interface FullBackupHistory { backups: FullBackupInfo[]; restores: RestoreHistoryRow[]; safety: SafetyBackup[]; folder: string }

export interface Finding { severity: 'block' | 'review' | 'info'; code: string; message: string }
export interface Job<R = unknown> {
  id: string; kind: 'create' | 'verify' | 'restore'; state: 'running' | 'done' | 'failed'; step: string; log: string[]; startedAt: string; finishedAt: string | null;
  result?: R; error?: { code: string; message: string; findings?: Finding[] };
}

export interface VerifyResult {
  ok: true; kind: 'shop' | 'database'; encrypted: boolean; formatVersion: number; shop: { name: string; companyName: string | null };
  createdAt: string; entries: number; bytes: number; contentHash: string; seconds: number;
}
export interface UploadResult { id: string; bytes: number; encrypted: boolean; formatVersion: number }

/** `value` = after the restore; `current` = the shop as it is now (only when the shop already holds business data). */
export interface Figure { group: string; label: string; value: string | number; unit?: 'money' | 'qty' | 'count' | 'text'; current?: string | number }
export interface UserPreview {
  kind: 'shop' | 'database';
  file: { encrypted: boolean; bytes: number; formatVersion: number };
  canRestore: boolean;
  requiredAcknowledgements: string[];
  source: { shopName: string; companyName: string | null; createdAt: string; edition: string; appVersion: string; schema: string; storageTimezone: string; businessTimezone: string; contentHash: string };
  destination: { shop: string; owner: string; fresh: boolean; replacesCurrentData: boolean; replaces: { label: string; count: number }[]; localUsers: number };
  figures: Figure[];
  files: { found: number; references: number; missing: number; damaged: number; refused: number; megabytes: number };
  transformations: { id: string; title: string; text: string }[];
  exclusions: { what: string; why: string; rows?: number }[];
  users: { username: string; name: string; role: string | null; willBecome: string; renamed: boolean }[];
  sourceAnomalies: { code: string; title: string; count: number; note: string }[];
  blockers: { code: string; message: string }[];
  timezoneNote: string;
}

export interface ControlDifference { key: string; label: string; source: string; destination: string; expectedDestination?: string; transformed?: boolean }
export interface IntegrityRow { code: string; description: string; source: number; destination: number; status: 'preserved' | 'resolved by declared transformation' | 'DEFECT' }
export interface ShopRestoreResult {
  kind: 'shop'; restoreId: string; ok: boolean; preRestoreBackup: string | null; reload: true;
  summary: {
    controlsCompared: number; controlDifferences: number; expectedDifferences: ControlDifference[];
    files: { expected: number; present: number; hashMatches: number; mismatches: string[]; unreferencedSourceReferences: number; removedOld?: number };
    replaced?: Record<string, number>;
    timezone: { before: string; declared: string; rebasedColumns: number; rebasedRows: number };
    transformations: { id: string; description: string; source?: string | number | null; destination?: string | number | null }[];
    integrity: { preservedSourceAnomalies: IntegrityRow[]; restoreDefects: IntegrityRow[] };
    startedAt: string; committedAt: string | null;
    tables: { table: string; source: number; destination: number; note?: string }[];
    users: { username: string; willBecome: string }[];
  };
}
export interface DatabaseRestoreResult { kind: 'database'; preRestoreBackup: string | null; pictures: { restored: number; unchanged: number; removed: number } | null; importedAs: string; reload: true }
export type RestoreResult = ShopRestoreResult | DatabaseRestoreResult;

const base = '/shop/data/full-backup';

export const fullBackupApi = {
  history: () => apiClient.get<FullBackupHistory>(`${base}/history`),
  startCreate: (passphrase: string) => apiClient.post<Job<FullBackupInfo>>(`${base}/create`, { passphrase }),
  job: <R = unknown>(id: string) => apiClient.get<Job<R>>(`${base}/jobs/${encodeURIComponent(id)}`),
  upload: (file: File) => apiClient.post<UploadResult>(`${base}/upload`, file, { headers: { 'Content-Type': 'application/octet-stream' } }),
  discardUpload: (id: string) => apiClient.delete<{ success: boolean }>(`${base}/upload/${encodeURIComponent(id)}`),
  startVerify: (ref: FileRef, passphrase: string) => apiClient.post<Job<VerifyResult>>(`${base}/verify`, { ref, passphrase }),
  preview: (ref: FileRef, passphrase: string, decisions: { acknowledgeUserCollisions?: boolean; acknowledgeReplace?: boolean } = {}) => apiClient.post<UserPreview>(`${base}/preview`, { ref, passphrase, decisions }),
  startRestore: (ref: FileRef, passphrase: string, decisions: { acknowledgeUserCollisions?: boolean; acknowledgeReplace?: boolean }, confirm: { password: string; shopName?: string }) =>
    apiClient.post<Job<RestoreResult>>(`${base}/restore`, { ref, passphrase, decisions, confirm }),
  report: (restoreId: string) => apiClient.get<unknown>(`${base}/restores/${encodeURIComponent(restoreId)}/report`),
};

/** Wait for a server job, reporting each step. A failed job is thrown in the same shape as any other request error. */
export async function waitForJob<R>(first: Job<R>, onStep: (step: string) => void = () => undefined, pollMs = 700): Promise<R> {
  let job = first;
  let misses = 0;
  for (;;) {
    onStep(job.step);
    if (job.state === 'done') return job.result as R;
    if (job.state === 'failed') throw { error: job.error?.message ?? 'The operation failed.', message: job.error?.message, code: job.error?.code, data: { findings: job.error?.findings } };
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      job = await fullBackupApi.job<R>(job.id);
      misses = 0;
    } catch (e: any) {
      // the server answers every request during the few seconds of the switch-over; a short silence is not a failure
      if (e?.status === 404 || ++misses > 40) throw e;
    }
  }
}

/**
 * The page is reloaded by MyShop itself while a restore switches over (the maintenance screen of WP-12). Only the id of the running job is kept
 * in this tab's session storage (no passphrase, no password, no data), so the screen can pick the restore up again and show its result.
 */
const JOB_KEY = 'myshop.fullbackup.restoreJob';
export const rememberRestoreJob = (id: string): void => { try { sessionStorage.setItem(JOB_KEY, id); } catch { /* private window */ } };
export const pendingRestoreJob = (): string | null => { try { return sessionStorage.getItem(JOB_KEY); } catch { return null; } };
export const forgetRestoreJob = (): void => { try { sessionStorage.removeItem(JOB_KEY); } catch { /* ignore */ } };
/** Review E-5: a restore from the Backups list also replaces the users; the sign-in page says why the tab was signed out. */
const LIST_KEY = 'myshop.backup.listRestore';
/** The value is when the restore was asked for, so a later restore is told apart from an earlier one (review G-7). */
export const rememberListRestore = (): void => { try { sessionStorage.setItem(LIST_KEY, String(Date.now())); } catch { /* private window */ } };
export const listRestoreMark = (): string | null => { try { return sessionStorage.getItem(LIST_KEY); } catch { return null; } };
export const listRestorePending = (): boolean => listRestoreMark() != null;
/** Forget the marker; with a mark, only if no newer restore has set it since. */
export const forgetListRestore = (mark?: string | null): void => {
  try { if (mark == null || sessionStorage.getItem(LIST_KEY) === mark) sessionStorage.removeItem(LIST_KEY); } catch { /* ignore */ }
};

/**
 * uat.28 retest R-1: a restore that fails often answers while the "Restoring a backup" screen covers the page, and that
 * screen then reloads the page. The owner must still read how it ended, so the message is kept in this tab's session
 * storage (the message and its time only: no password, no data) and shown by RestoreFailureNotice until it is closed.
 */
const FAILURE_KEY = 'myshop.backup.restoreFailure';
export const RESTORE_FAILURE_EVENT = 'myshop:restore-failure';
export interface RestoreFailure { title: string; text: string; at?: string }
/**
 * Keep how a restore failed. `started`: the restore was accepted (a Full Backup job), so any failure it reports is kept
 * (review G-1). Otherwise a refusal before anything started stays where it was typed: a wrong password or shop name, a
 * blocked restore, another restore already running, a request that was never sent.
 */
export const reportRestoreFailure = (e: unknown, opts: { started?: boolean } = {}): void => {
  forgetListRestore();
  const code = String((e as any)?.code ?? '');
  const status = Number((e as any)?.status ?? 0);
  if ((e as any)?.notSent || code === 'MAINTENANCE') return;
  const started = opts.started === true;
  const keep = started || code.startsWith('RESTORE_') || code === 'FAILED' || code === 'SAFETY_BACKUP_FAILED' || code === 'HYBRID_BACKUP_ACCESS' || status >= 500 || (!code && !status);
  if (!keep) return;
  const d = describeFailure(e);
  const lost = !code && !status;
  const f: RestoreFailure = lost
    ? { title: 'The restore may not have finished', text: 'MyShop lost the connection while the restore was running, so this screen cannot tell how it ended. Check that the shop shows the data you expect before you use it, or restore again.' }
    : { title: restoreFailureTitle(code) ?? (started ? 'The restore did not finish' : d.title), text: d.text };
  f.at = new Date().toISOString();
  try { sessionStorage.setItem(FAILURE_KEY, JSON.stringify(f)); } catch { /* private window: the notice still shows until a reload */ }
  window.dispatchEvent(new CustomEvent(RESTORE_FAILURE_EVENT, { detail: f }));
};
export const pendingRestoreFailure = (): RestoreFailure | null => {
  try { const v = sessionStorage.getItem(FAILURE_KEY); return v ? JSON.parse(v) : null; } catch { return null; }
};
export const forgetRestoreFailure = (): void => { try { sessionStorage.removeItem(FAILURE_KEY); } catch { /* ignore */ } };
function restoreFailureTitle(code: unknown): string | null {
  if (code === 'RESTORE_INCOMPLETE') return 'The restore failed: do not use the shop';
  if (code === 'RESTORE_UNDONE' || code === 'RESTORE_FAILED' || code === 'SAFETY_BACKUP_FAILED' || code === 'HYBRID_BACKUP_ACCESS') return 'The backup was not restored';
  if (code === 'RESTORE_PICTURES_FAILED') return 'The pictures were not restored';
  return null;
}

export async function downloadFullBackup(name: string): Promise<string> {
  const blob = await apiClient.getBlob(`${base}/files/${encodeURIComponent(name)}`);
  return saveBlob(blob, name);
}

export function saveJson(value: unknown, name: string): string {
  return saveBlob(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), name);
}

/** What the owner reads for each way a file can fail to open: four different causes, four different texts. */
export function describeFailure(e: any): { title: string; text: string } {
  const text = String(e?.error ?? e?.message ?? 'The request failed.');
  switch (e?.code) {
    case 'INVALID_PASSPHRASE': return { title: 'Wrong passphrase', text: 'The passphrase does not open this backup. The file itself is not damaged; nothing was opened or changed. Check the passphrase and try again.' };
    case 'PASSPHRASE_REQUIRED': return { title: 'Passphrase needed', text: 'This backup is protected. Enter the passphrase that was used when it was made.' };
    case 'DAMAGED': return { title: 'The file is damaged', text: 'This backup is damaged or incomplete and cannot be trusted. Nothing was changed. Use another copy of the backup.' };
    case 'UNSUPPORTED_VERSION': return { title: 'This file needs a newer MyShop', text: 'This backup was made by a newer or unknown version of MyShop. Update MyShop on this PC, then try again. Nothing was changed.' };
    case 'NOT_A_BACKUP': return { title: 'This is not a MyShop backup', text: 'The chosen file is not a MyShop backup file (.myshopbackup). Nothing was changed.' };
    default: return { title: 'Could not finish', text };
  }
}
