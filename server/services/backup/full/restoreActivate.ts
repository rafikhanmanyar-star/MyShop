/**
 * Full Shop Restore, part 2: ACTIVATION, RECONCILIATION, INTEGRITY REPORT and RECOVERY (FB-5/FB-6/FB-7).
 *
 * Activation is the only phase that changes the shop, and it can never leave a half-restored one:
 *   1. the mandatory pre-restore backup (database + pictures) is made; if it fails nothing else happens;
 *   2. an intent journal is written (restore/<id>/INTENT.json: what will be placed, which backup protects the old state);
 *   3. the verified files are copied into `uploads` under names that embed the restore (inert until a row points at them);
 *   4. ONE database transaction: advisory lock, the empty-destination check again, deliberate replacement of the seed rows, re-expression of
 *      the few surviving rows in the source's storage zone, insertion of the staged data, the commit marker (`restore_records`) and the
 *      reconciliation of EVERY control against the snapshot; any difference rolls everything back;
 *   5. after the commit: the staging is dropped, the fresh-read reconciliation and the Post-Restore Integrity Report are written.
 * A crash at any point leaves the complete old state or the complete new state: `recoverRestores` decides by the commit marker, which is
 * inside the same transaction as the data.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { compareControls, runControls, type ControlDifference, type ControlResult } from './controls.js';
import { computeAnomalies } from './integrity.js';
import { inspectDestination, KEPT_AT_RESTORE, PURGE_BEFORE_REPLACE, SETTINGS_TABLES, UPLOAD_DIRS } from './restoreDestination.js';
import { RestoreBlocked, stageExpectations, type RestoreEnv, type StagedRestore, type UserPlan } from './restoreStage.js';
import { restorableTables, tableGraph } from './ownership.js';
import { declareStorageTimezone, rebaseTimestampColumns } from '../../../utils/timezonePolicy.js';
import type { Finding } from './exporter.js';
import type { SourceAnomaly } from './format.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sha256Hex = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** Test seam: throwing this at a named point stands in for the process dying there (no cleanup runs). */
export class SimulatedCrash extends Error {
  constructor(public point: string) { super(`simulated crash at ${point}`); }
}
export type CrashPoint = 'after-intent' | 'after-files' | 'before-commit' | 'after-commit';
export interface ActivateHooks { at?: (point: CrashPoint) => void | Promise<void> }

export interface RestoreReport {
  restoreId: string;
  tenantId: string;
  backup: { contentHash: string; manifestSha256: string; shop: string; createdAt: string; sourceSchema: string };
  startedAt: string;
  committedAt: string | null;
  preRestoreBackup: string | null;
  timezone: { before: string; declared: string; rebasedColumns: number; rebasedRows: number };
  /** Every control of the snapshot compared with the destination. */
  controls: { compared: number; differences: ControlDifference[]; expectedDifferences: ControlDifference[] };
  /** Every supported table: rows in the snapshot and rows now. */
  tables: { table: string; source: number; destination: number; note?: string }[];
  files: { expected: number; present: number; hashMatches: number; mismatches: string[]; unreferencedSourceReferences: number; /** Pictures/files of the replaced shop that the backup does not use (removed after the commit). */ removedOld?: number };
  users: UserPlan[];
  seedReplacement: { replaced: Record<string, number>; kept: string[]; terminalRepointedTo: string | null };
  transformations: { id: string; description: string; source?: string | number | null; destination?: string | number | null }[];
  integrity: IntegrityReport;
  ok: boolean;
}

export interface IntegrityRow { code: string; description: string; source: number; destination: number; status: 'preserved' | 'resolved by declared transformation' | 'DEFECT' }
export interface IntegrityReport {
  /** What the source history contains that a stricter application would not have created: carried exactly, never repaired by the restore. */
  preservedSourceAnomalies: IntegrityRow[];
  /** A difference between the snapshot and the destination that no declared transformation explains. Must be empty. */
  restoreDefects: IntegrityRow[];
}

export interface RestoreOutcome {
  restoreId: string;
  committed: boolean;
  dryRun: boolean;
  preRestoreBackup: string | null;
  report: RestoreReport;
  /** The API process must restart so it runs in the declared storage zone. */
  restartRequired: boolean;
}

const INTEGRITY_CODES = new Set(['BATCH_STOCK_DRIFT', 'NEGATIVE_STOCK', 'DUPLICATE_BARCODE', 'NAME_WHITESPACE', 'SKU_WHITESPACE', 'LEDGER_UNBALANCED_JOURNAL', 'ABSURD_TOTAL_PAID', 'COUNTER_LEDGER_MISMATCH', 'STALE_RESERVATION', 'OPEN_SHIFT', 'SALES_WITHOUT_SHIFT']);

export async function integrityReport(q: Q, tenantId: string, source: SourceAnomaly[]): Promise<IntegrityReport> {
  const dest = await computeAnomalies(q, tenantId);
  const d = new Map(dest.map((a) => [a.code, a]));
  const s = new Map(source.filter((a) => INTEGRITY_CODES.has(a.code)).map((a) => [a.code, a]));
  const preserved: IntegrityRow[] = [];
  const defects: IntegrityRow[] = [];
  for (const code of new Set([...s.keys(), ...d.keys()])) {
    const sa = s.get(code);
    const da = d.get(code);
    const row: IntegrityRow = { code, description: (sa ?? da)!.description, source: sa?.count ?? 0, destination: da?.count ?? 0, status: 'preserved' };
    if (code === 'STALE_RESERVATION' && (da?.count ?? 0) === 0) row.status = 'resolved by declared transformation';
    else if (row.source !== row.destination) row.status = 'DEFECT';
    (row.status === 'DEFECT' ? defects : preserved).push(row);
  }
  return { preservedSourceAnomalies: preserved.sort((a, b) => a.code.localeCompare(b.code)), restoreDefects: defects };
}

/** What the declared transformations and the kept seed rows change in the controls of the destination (and nothing else may differ). */
export interface KeptState { auditRows: number; keptTerminals: number; keptBranches: number; settingsRows: Record<string, number> }
export function destinationExpectations(source: ControlResult[], kept: KeptState): Partial<Record<string, string>> {
  const exp = { ...stageExpectations(source) } as Partial<Record<string, string>>;
  const n = (k: string) => Number(source.find((c) => c.key === k)?.value ?? 0);
  exp['rows.shop_terminals'] = String(n('rows.shop_terminals') + kept.keptTerminals); // this shop's own terminals stay active beside the restored (historical) ones
  exp['terminals.count'] = String(n('terminals.count') + kept.keptTerminals);
  for (const t of SETTINGS_TABLES) exp[`rows.${t}`] = String(n(`rows.${t}`) > 0 ? n(`rows.${t}`) : kept.settingsRows[t] ?? 0); // with no source row the shop's own row stays
  if (n('rows.shop_branches') === 0) { exp['rows.shop_branches'] = String(kept.keptBranches); exp['branches.count'] = String(kept.keptBranches); } // a source without any branch: the shop's branches stay
  exp['rows.audit_log'] = String(n('rows.audit_log') + kept.auditRows); // this shop's own audit trail stays
  return exp;
}

/** Files of the replaced shop that the restored shop does not use. Content-addressed names make a placed file unmistakable: everything else in the upload folders is the old shop's. */
export async function removeStaleUploads(uploadsRoot: string, keep: Set<string>): Promise<number> {
  let removed = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (!keep.has(r)) { await fs.promises.rm(path.join(dir, e.name), { force: true }); removed += 1; }
    }
  };
  for (const d of UPLOAD_DIRS) await walk(path.join(uploadsRoot, d), d);
  return removed;
}

const pgClient = (env: RestoreEnv) => new pg.Client({ connectionString: env.connectionString, ...(env.ssl ? { ssl: { rejectUnauthorized: false } } : {}) });
const qOf = (c: pg.Client): Q => async (sql, p) => (await c.query(sql, p)).rows;

interface Intent {
  restoreId: string; tenantId: string; schema: string; contentHash: string; manifestSha256: string; preRestoreBackup: string | null; startedAt: string;
  /** Paths (relative to the uploads folder) this restore places, with their hashes. `preexisting`: the shop already had exactly this file (a roll back keeps it). */
  placed: { rel: string; sha256: string; preexisting?: boolean }[];
}
const intentPath = (workDir: string) => path.join(workDir, 'INTENT.json');
const writeJsonSync = (file: string, value: unknown) => {
  const fd = fs.openSync(file, 'w');
  try { fs.writeSync(fd, JSON.stringify(value, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};
const fileSha = (p: string): string => sha256Hex(fs.readFileSync(p));
/** Streaming hash that never holds the event loop: the shop keeps answering (the screen polls progress) while the files of a big shop are placed and checked. */
const fileShaAsync = (p: string): Promise<string> => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(p, { highWaterMark: 1 << 20 }).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
const exists = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

export async function activateRestore(env: RestoreEnv, staged: StagedRestore, opts: { dryRun?: boolean } & ActivateHooks = {}): Promise<RestoreOutcome> {
  const log = env.log ?? (() => undefined);
  const dry = !!opts.dryRun;
  const m = staged.manifest;
  const facts = staged.destination;
  const startedAt = new Date().toISOString();
  let preRestore: string | null = null;
  const placed: Intent['placed'] = [];

  if (!dry) {
    if (!env.preRestoreBackup) throw new RestoreBlocked('PRE_RESTORE_BACKUP_REQUIRED', 'A backup of the current state must be made before restoring; none is configured, so nothing was changed.');
    try {
      preRestore = (await env.preRestoreBackup()).filename;
    } catch (e: any) {
      throw new RestoreBlocked('PRE_RESTORE_BACKUP_FAILED', `The backup made before restoring failed, so nothing was changed: ${e?.message ?? e}`);
    }
    log(`  pre-restore backup: ${preRestore}`);
    // the pre-restore backup is part of the old state: the destination must still be a seed-only shop afterwards
    const intent: Intent = { restoreId: staged.id, tenantId: facts.tenantId, schema: staged.schema, contentHash: m.contentHash, manifestSha256: staged.manifestSha256, preRestoreBackup: preRestore, startedAt, placed: [] };
    // which files this restore will place (decided before any is copied, so recovery knows exactly what to remove)
    for (const [, lp] of staged.localPaths) placed.push({ rel: lp.path.replace(/^\/uploads\//, ''), sha256: lp.sha256, preexisting: false });
    // which of them the shop already has, identical (a roll back must never remove a file the old shop had); a different file under the same name stops the restore
    for (const p of placed) {
      const dst = path.join(env.uploadsRoot, p.rel);
      if (await exists(dst)) {
        if ((await fileShaAsync(dst)) !== p.sha256) throw new RestoreBlocked('FILE_NAME_CONFLICT', `The file ${p.rel} already exists here with different content. Nothing was changed.`);
        p.preexisting = true;
      }
    }
    intent.placed = placed;
    writeJsonSync(intentPath(staged.workDir), intent);
    await opts.at?.('after-intent');
    for (const [, lp] of staged.localPaths) {
      const src = path.join(staged.filesDir, path.basename(lp.entry));
      const dst = path.join(env.uploadsRoot, lp.path.replace(/^\/uploads\//, ''));
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      if (!placed.find((p) => p.rel === lp.path.replace(/^\/uploads\//, ''))?.preexisting) {
        const tmp = `${dst}.restoring-${staged.id.slice(0, 8)}`;
        await fs.promises.copyFile(src, tmp);
        if ((await fileShaAsync(tmp)) !== lp.sha256) { fs.rmSync(tmp, { force: true }); throw new Error(`file ${lp.path} did not copy correctly`); }
        await fs.promises.rename(tmp, dst);
      }
    }
    await opts.at?.('after-files');
  }

  const client = pgClient(env);
  await client.connect();
  const q = qOf(client);
  const S = ident(staged.schema);
  const tenant = facts.tenantId;
  const replaced: Record<string, number> = {};
  let terminalRepointedTo: string | null = null;
  let tzInfo = { before: facts.storageZone, declared: m.timestampPolicy.storageZone, rebasedColumns: 0, rebasedRows: 0 };
  let report: RestoreReport | null = null;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop-full-restore'))`);
    // the destination must still be a seed-only shop at this very moment (the files placed above are ours, so they are not counted)
    const again = await inspectDestination(q, null);
    if (again.blocks.length || !again.facts) throw new RestoreBlocked('DESTINATION_CHANGED', 'The destination changed after the preview; nothing was restored.', again.blocks);
    if (again.facts.tenantId !== tenant || again.facts.owner.id !== facts.owner.id) throw new RestoreBlocked('DESTINATION_CHANGED', 'The destination shop changed after the preview.');
    // what the safety backup holds must still be what is about to be replaced
    const moved = restorableTables().filter((t) => t !== 'audit_log' && again.facts!.counts[t] !== facts.counts[t]);
    if (moved.length) throw new RestoreBlocked('DESTINATION_CHANGED', `The shop changed after the safety backup was made (${moved.slice(0, 4).join(', ')}); nothing was replaced. Try again.`);
    const keptUserIds = facts.users.map((u) => u.id);
    const stagedCounts: Record<string, number> = {};
    for (const t of restorableTables()) stagedCounts[t] = Number((await q(`SELECT COUNT(*)::int AS n FROM ${S}.${ident(t)}`))[0].n);

    // ---- seed replacement (decision D7): deliberate, table by table ----------------------------------------------------------------------------
    const stagedBranches = stagedCounts['shop_branches'] > 0;
    // records of features a backup does not carry that would block the replacement (mobile / voice orders): removed with the business data they belong to
    for (const t of PURGE_BEFORE_REPLACE) {
      const present = (await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`]))[0]?.ok;
      if (!present) continue;
      const r = await client.query(`DELETE FROM ${ident(t)} WHERE tenant_id = $1`, [tenant]);
      if (r.rowCount) replaced[t] = r.rowCount;
    }
    for (const t of [...restorableTables()].reverse()) {
      if (t === 'tenants' || KEPT_AT_RESTORE.has(t) || t === 'shop_branches') continue;
      const g = tableGraph(t);
      if (g.link !== 'tenant') continue;
      if (SETTINGS_TABLES.includes(t) && stagedCounts[t] === 0) continue; // no source row: the seed row stays
      const r = await client.query(`DELETE FROM ${ident(t)} WHERE tenant_id = $1`, [tenant]);
      if (r.rowCount) replaced[t] = r.rowCount;
    }
    // what an earlier restore brought in as HISTORY (old users, old counters) is part of the shop being replaced; this shop's own accounts and terminals stay
    for (const t of ['shop_terminals', 'users']) {
      const r = await client.query(`DELETE FROM ${ident(t)} WHERE tenant_id = $1 AND restored_historical`, [tenant]);
      if (r.rowCount) replaced[`${t} (history)`] = r.rowCount;
    }
    // the old branches go BEFORE the backup's arrive (a restore over the same backup brings the same ids). This shop's own terminals cannot be without a
    // branch, so they wait on a holding branch until the restored one exists.
    let holdBranch: string | null = null;
    if (stagedBranches && facts.branchIds.length) {
      holdBranch = (await client.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, '(restore in progress)', '~hold-' || substr($2, 1, 8)) RETURNING id`, [tenant, staged.id])).rows[0].id as string;
      await client.query(`UPDATE shop_terminals SET branch_id = $2 WHERE tenant_id = $1 AND NOT restored_historical`, [tenant, holdBranch]);
      await client.query(`DELETE FROM shop_branches WHERE tenant_id = $1 AND id = ANY($2::text[])`, [tenant, facts.branchIds]);
      replaced['shop_branches'] = facts.branchIds.length;
    }
    // the surviving rows were written in this PC's zone: re-express them in the source's storage zone BEFORE the staged rows (already in it) arrive
    const fromZone = facts.storageZone;
    const toZone = m.timestampPolicy.storageZone;
    const rb = await rebaseTimestampColumns({ query: async (s: string, p?: any[]) => (await client.query(s, p)).rows }, fromZone, toZone);
    await declareStorageTimezone({ query: async (s: string, p?: any[]) => (await client.query(s, p)).rows }, toZone);
    tzInfo = { before: fromZone, declared: toZone, rebasedColumns: rb.columns, rebasedRows: rb.rows };

    // the shop profile (the destination keeps its id and slug)
    const prof = (await q(`SELECT name, company_name, email, phone, address, brand_color, logo_url, timezone FROM ${S}."tenants" LIMIT 1`))[0];
    if (prof) {
      await client.query(
        `UPDATE tenants SET name = COALESCE($2, name), company_name = COALESCE($3, company_name), email = COALESCE(NULLIF($4, ''), email), phone = COALESCE($5, phone), address = COALESCE($6, address),
                brand_color = COALESCE($7, brand_color), logo_url = $8, timezone = COALESCE($9, timezone), updated_at = NOW() WHERE id = $1`,
        [tenant, prof.name, prof.company_name, prof.email, prof.phone, prof.address, prof.brand_color, prof.logo_url, prof.timezone]
      );
    }

    // ---- insert the staged data, in dependency order ---------------------------------------------------------------------------------------------
    for (const t of restorableTables()) {
      if (t === 'tenants' || stagedCounts[t] === 0) continue;
      const cols = (await q(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [`${S}.${ident(t)}`])).map((r: any) => ident(r.name)).join(', ');
      await client.query(`INSERT INTO public.${ident(t)} (${cols}) SELECT ${cols} FROM ${S}.${ident(t)}`);
      log(`  restored ${t}: ${stagedCounts[t]} rows`);
    }

    // ---- reconcile the seed's operational rows with the restored ones -------------------------------------------------------------------------
    if (holdBranch) {
      const target = (await q(`SELECT id FROM shop_branches WHERE tenant_id = $1 AND id <> $2 ORDER BY (code = 'MAIN') DESC, created_at, id LIMIT 1`, [tenant, holdBranch]))[0]?.id ?? null;
      if (target) {
        terminalRepointedTo = target;
        // this shop's own terminals and accounts move to the restored branch
        await client.query(`UPDATE shop_terminals SET branch_id = $2 WHERE tenant_id = $1 AND NOT restored_historical`, [tenant, target]);
        await client.query(`UPDATE users SET user_selected_branch_id = $2 WHERE id = ANY($1::text[])`, [keptUserIds, target]);
        await client.query(`DELETE FROM shop_branches WHERE id = $1`, [holdBranch]);
      }
    }
    if (stagedCounts['pos_settings'] > 0 && facts.seed.printerName != null) await client.query(`UPDATE pos_settings SET default_printer_name = $2 WHERE tenant_id = $1`, [tenant, facts.seed.printerName]);
    const preAudit = facts.counts['audit_log'] ?? 0;

    // restoring the same backup again replaces the earlier record of that backup (one row per backup content)
    await client.query(`DELETE FROM restore_records WHERE tenant_id = $1 AND content_hash = $2`, [tenant, m.contentHash]);
    // ---- the commit marker, inside the same transaction as the data ------------------------------------------------------------------------------
    await client.query(
      `INSERT INTO restore_records (tenant_id, restore_id, content_hash, manifest_sha256, format_version, source_shop_id, source_shop_name, source_edition, source_lineage, source_schema_level, adapter, backup_created_at, restored_by, pre_restore_backup, decisions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
      [tenant, staged.id, m.contentHash, staged.manifestSha256, m.version, m.source.shop.id, m.source.shop.name, m.source.edition, m.source.schema.lineage, m.source.schema.migrationLevel, m.adapter ? `${m.adapter.id}@${m.adapter.version}` : null, m.createdAt, env.actor.id, preRestore, JSON.stringify(staged.decisions)]
    );

    // ---- in-transaction reconciliation: any difference rolls everything back ---------------------------------------------------------------
    const kept: KeptState = { auditRows: preAudit, keptTerminals: facts.terminals.length, keptBranches: facts.branchIds.length, settingsRows: facts.seed.settingsRows };
    const expect = destinationExpectations(staged.sourceControls.controls, kept);
    const now = await runControls(q, { tenantId: tenant, storageZone: m.timestampPolicy.storageZone, businessZone: m.timestampPolicy.businessZone, ignoreUsers: facts.users.map((u) => u.id) });
    const cmp = compareControls(staged.sourceControls.controls, now, expect);
    if (cmp.differences.length) {
      throw new RestoreBlocked('RECONCILIATION_FAILED', `The restored data does not reproduce the snapshot (${cmp.differences.length} control(s) differ). Nothing was changed.`,
        cmp.differences.slice(0, 20).map((d) => ({ severity: 'block' as const, code: 'CONTROL_DIFFERENCE', message: `${d.label}: snapshot ${d.source}, restored ${d.destination}, expected ${d.expectedDestination}`, table: d.key })));
    }
    // UAT25 Review A M-2 / MD-04: a backup taken before migration 114 carries no expense approvals. Apply the same
    // standard allowlist as migration 117 (unchanged, unreviewed heads only; no rows added, nothing posted). Backups from
    // 114 on carry the accountant's own approvals and are left exactly as restored.
    if (Number(m.source.schema.migrationLevel) < 114) {
      const { approveStandardExpenseAccounts } = await import('../../standardPosting.js');
      await approveStandardExpenseAccounts({ query: q }, tenant, 'standard-allowlist:v1 (restore of pre-114 backup)');
    }
    report = await buildReport(q, staged, { startedAt, committedAt: null, preRestore, tz: tzInfo, cmp, replaced, terminalRepointedTo, facts, includeFiles: false, uploadsRoot: env.uploadsRoot, ignoreUsers: facts.users.map((u) => u.id) });
    if (dry) {
      await client.query('ROLLBACK');
      await client.end().catch(() => undefined);
      return { restoreId: staged.id, committed: false, dryRun: true, preRestoreBackup: null, report, restartRequired: false };
    }
    await opts.at?.('before-commit');
    await client.query('COMMIT');
    await opts.at?.('after-commit');
  } catch (e) {
    if (e instanceof SimulatedCrash) { client.removeAllListeners(); client.on('error', () => undefined); (client as any).connection?.stream?.destroy(); throw e; }
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
    if (!dry) {
      for (const p of placed) if (!p.preexisting) fs.rmSync(path.join(env.uploadsRoot, p.rel), { force: true });
      for (const p of placed) fs.rmSync(`${path.join(env.uploadsRoot, p.rel)}.restoring-${staged.id.slice(0, 8)}`, { force: true });
      fs.rmSync(intentPath(staged.workDir), { force: true });
    }
    throw e;
  }

  // ---- committed ---------------------------------------------------------------------------------------------------------------------------------
  const committedAt = new Date().toISOString();
  try {
    const q2 = q;
    const expect = destinationExpectations(staged.sourceControls.controls, { auditRows: facts.counts['audit_log'] ?? 0, keptTerminals: facts.terminals.length, keptBranches: facts.branchIds.length, settingsRows: facts.seed.settingsRows });
    const fresh = await runControls(q2, { tenantId: tenant, storageZone: m.timestampPolicy.storageZone, businessZone: m.timestampPolicy.businessZone, ignoreUsers: facts.users.map((u) => u.id) });
    const cmp = compareControls(staged.sourceControls.controls, fresh, expect);
    report = await buildReport(q2, staged, { startedAt, committedAt, preRestore, tz: tzInfo, cmp, replaced, terminalRepointedTo, facts, includeFiles: true, uploadsRoot: env.uploadsRoot, ignoreUsers: facts.users.map((u) => u.id) });
    // the old shop's pictures and attachments that the backup does not use are removed now that the restored shop is committed (the safety backup holds them)
    report.files.removedOld = await removeStaleUploads(env.uploadsRoot, new Set(placed.map((p) => p.rel))).catch(() => 0);
    await client.query(`UPDATE restore_records SET report = $3::jsonb WHERE tenant_id = $1 AND restore_id = $2`, [tenant, staged.id, JSON.stringify(report)]);
    await client.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    fs.writeFileSync(path.join(staged.workDir, 'REPORT.json'), JSON.stringify(report, null, 1));
    fs.writeFileSync(path.join(staged.workDir, 'COMMITTED.json'), JSON.stringify({ restoreId: staged.id, committedAt }));
    fs.rmSync(intentPath(staged.workDir), { force: true });
    fs.rmSync(staged.filesDir, { recursive: true, force: true });
    try {
      await client.query(`INSERT INTO audit_log (tenant_id, entity, entity_id, action, actor_id, actor_name, actor_role, after) VALUES ($1, 'shop', $1, 'full_shop_restored', $2, $3, 'admin', $4::jsonb)`,
        [tenant, env.actor.id, env.actor.name ?? '', JSON.stringify({ restoreId: staged.id, contentHash: m.contentHash, ok: report.ok })]);
    } catch { /* the registry row and the books are the record */ }
  } finally {
    await client.end().catch(() => undefined);
  }
  return { restoreId: staged.id, committed: true, dryRun: false, preRestoreBackup: preRestore, report: report!, restartRequired: true };
}

interface ReportArgs {
  startedAt: string; committedAt: string | null; preRestore: string | null; tz: RestoreReport['timezone']; cmp: ReturnType<typeof compareControls>;
  replaced: Record<string, number>; terminalRepointedTo: string | null; facts: StagedRestore['destination']; includeFiles: boolean; uploadsRoot: string; ignoreUsers: string[];
}

async function buildReport(q: Q, staged: StagedRestore, a: ReportArgs): Promise<RestoreReport> {
  const m = staged.manifest;
  const tenant = a.facts.tenantId;
  const tables = [];
  for (const t of m.tables) {
    const g = tableGraph(t.name);
    const dest = t.name === 'tenants' ? 1
      : t.name === 'users' ? Number((await q(`SELECT COUNT(*)::int AS n FROM users WHERE tenant_id = $1 AND NOT (id = ANY($2::text[]))`, [tenant, a.ignoreUsers]))[0].n)
      : g.link === 'tenant' ? Number((await q(`SELECT COUNT(*)::int AS n FROM ${ident(t.name)} WHERE tenant_id = $1`, [tenant]))[0].n)
      : Number((await q(`SELECT COUNT(*)::int AS n FROM ${ident(t.name)} x WHERE x.user_id IN (SELECT id FROM users WHERE tenant_id = $1 AND NOT (id = ANY($2::text[])))`, [tenant, a.ignoreUsers]))[0].n);
    const note = t.name === 'shop_terminals' ? 'the Standalone terminal stays active in addition'
      : t.name === 'audit_log' ? 'the destination keeps its own set-up entries'
      : SETTINGS_TABLES.includes(t.name) && t.rows === 0 ? 'the source had no row; the set-up row stays'
      : undefined;
    tables.push({ table: t.name, source: t.rows, destination: dest, ...(note ? { note } : {}) });
  }
  let files = { expected: 0, present: 0, hashMatches: 0, mismatches: [] as string[], unreferencedSourceReferences: staged.filesIndex.filter((r) => r.status !== 'included').reduce((n, r) => n + r.owners.length, 0) };
  if (a.includeFiles) {
    for (const [, lp] of staged.localPaths) {
      files.expected += 1;
      const p = path.join(a.uploadsRoot, lp.path.replace(/^\/uploads\//, ''));
      if (await exists(p)) { files.present += 1; if ((await fileShaAsync(p)) === lp.sha256) files.hashMatches += 1; else files.mismatches.push(lp.path); } else files.mismatches.push(lp.path);
    }
    // every restored reference points at a placed file
    const refs = await q(`SELECT image_url AS u FROM shop_products WHERE tenant_id = $1 AND image_url IS NOT NULL`, [tenant]);
    for (const r of refs) if (!fs.existsSync(path.join(a.uploadsRoot, String(r.u).replace(/^\/uploads\//, '')))) files.mismatches.push(String(r.u));
  }
  const reserved = m.controlsSummary?.['inventory.reserved'] ?? staged.sourceControls.controls.find((c) => c.key === 'inventory.reserved')?.value ?? null;
  const destReserved = (await q(`SELECT trim_scale(COALESCE(SUM(quantity_reserved), 0))::text AS v FROM shop_inventory WHERE tenant_id = $1`, [tenant]))[0]?.v ?? null;
  const integrity = await integrityReport(q, tenant, m.anomalies);
  const ok = a.cmp.differences.length === 0 && integrity.restoreDefects.length === 0 && (!a.includeFiles || files.mismatches.length === 0);
  return {
    restoreId: staged.id, tenantId: tenant,
    backup: { contentHash: m.contentHash, manifestSha256: staged.manifestSha256, shop: m.source.shop.name, createdAt: m.createdAt, sourceSchema: `${m.source.schema.lineage}@${m.source.schema.migrationLevel}` },
    startedAt: a.startedAt, committedAt: a.committedAt, preRestoreBackup: a.preRestore, timezone: a.tz,
    controls: { compared: a.cmp.compared, differences: a.cmp.differences, expectedDifferences: a.cmp.expectedDifferences },
    tables, files, users: staged.userPlan,
    seedReplacement: { replaced: a.replaced, kept: ['local user accounts', 'active terminals', 'audit trail'], terminalRepointedTo: a.terminalRepointedTo },
    transformations: m.transformations.map((t) => ({ id: t.id, description: t.description, ...(t.id === 'reservation-reset' ? { source: reserved, destination: destReserved } : {}) })),
    integrity, ok,
  };
}

// ---- recovery --------------------------------------------------------------------------------------------------------------------------------

export interface RecoveryResult { rolledBack: string[]; rolledForward: string[]; nothingToDo: boolean }

/** Run at start-up: finish or undo any restore that was interrupted. The commit marker (the restore_records row) decides. */
export async function recoverRestores(env: RestoreEnv): Promise<RecoveryResult> {
  const root = path.join(env.dataRoot, 'restore');
  const out: RecoveryResult = { rolledBack: [], rolledForward: [], nothingToDo: true };
  if (!fs.existsSync(root)) return out;
  const client = pgClient(env);
  await client.connect();
  try {
    for (const id of fs.readdirSync(root)) {
      const dir = path.join(root, id);
      const ip = intentPath(dir);
      if (!fs.existsSync(ip)) continue;
      out.nothingToDo = false;
      const intent: Intent = JSON.parse(fs.readFileSync(ip, 'utf8'));
      const committed = (await client.query(`SELECT 1 FROM restore_records WHERE tenant_id = $1 AND restore_id = $2`, [intent.tenantId, intent.restoreId])).rows.length > 0;
      if (committed) {
        // roll FORWARD: the data is there; make sure every placed file is there too, then clean up
        for (const p of intent.placed) {
          const dst = path.join(env.uploadsRoot, p.rel);
          if (fs.existsSync(dst) && fileSha(dst) === p.sha256) continue;
          const src = path.join(dir, 'files', `${p.sha256}${path.extname(p.rel)}`);
          if (!fs.existsSync(src) || fileSha(src) !== p.sha256) throw new Error(`restore ${id}: placed file ${p.rel} is missing and cannot be re-created`);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
        await removeStaleUploads(env.uploadsRoot, new Set(intent.placed.map((p) => p.rel))).catch(() => 0);
        await client.query(`DROP SCHEMA IF EXISTS ${ident(intent.schema)} CASCADE`);
        fs.writeFileSync(path.join(dir, 'COMMITTED.json'), JSON.stringify({ restoreId: id, recovered: true }));
        fs.rmSync(ip, { force: true });
        fs.rmSync(path.join(dir, 'files'), { recursive: true, force: true });
        out.rolledForward.push(id);
      } else {
        // roll BACK: the database never committed; remove exactly the files this restore placed and the staging
        for (const p of intent.placed) {
          if (!p.preexisting) fs.rmSync(path.join(env.uploadsRoot, p.rel), { force: true });
          fs.rmSync(`${path.join(env.uploadsRoot, p.rel)}.restoring-${id.slice(0, 8)}`, { force: true });
        }
        await client.query(`DROP SCHEMA IF EXISTS ${ident(intent.schema)} CASCADE`);
        fs.rmSync(dir, { recursive: true, force: true });
        out.rolledBack.push(id);
      }
    }
  } finally {
    await client.end();
  }
  return out;
}

export type { Finding };
