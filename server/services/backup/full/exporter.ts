/**
 * Tenant-scoped Full Shop Backup exporter (FB-2). READ-ONLY.
 *
 * It is not a loose set of `WHERE tenant_id = ?` queries. It starts at the tenant root and walks the approved ownership graph
 * (ownership.json) in dependency order inside ONE `REPEATABLE READ READ ONLY` transaction:
 *   - each carried table is read through its tenant link (`tenant_id`, or its parents for the few tables that have none);
 *   - every foreign key of every row must resolve to a row already in the export set; a row that points at a record of ANOTHER shop is
 *     an ISOLATION_VIOLATION and the export fails before anything is written (nothing is "fixed up", no foreign row is followed);
 *   - soft (unenforced) and polymorphic references are resolved the same way; one that points at nothing is a documented source anomaly,
 *     one that points at another shop's row is a violation;
 *   - the source schema must be understood by an adapter: unknown tables/columns, or source-only columns that hold data, fail the export
 *     instead of being dropped;
 *   - authentication secrets are never selected; the file lists every exclusion and every transformation the restore will apply;
 *   - controls and anomalies are computed in the same snapshot and stored in the backup as its immutable evidence.
 * Files are fetched only after the database transaction ends, and only the ones named by exported rows.
 */
import os from 'node:os';
import pg from 'pg';
import { normalizeShopTimezone } from '../../../utils/shopTimezone.js';
import { selectAdapter, defaultGuardSql, type Adapter } from './adapters.js';
import { CLASSIFICATION } from './classification.js';
import { runControls, type ControlsDocument, type ControlResult } from './controls.js';
import { EntryStager, writeBackup, type ManifestInput } from './container.js';
import { computeAnomalies } from './integrity.js';
import {
  ALLOWED_UPLOAD_DIRS, FILE_COLUMNS, contentEntryName, normalizeFileRef, sha256Buf, sniffFile,
  type FileRecord, type FileRef, type FilesSource,
} from './files.js';
import type { DeclaredTransformation, ExclusionSummary, SourceAnomaly, TableInfo } from './format.js';
import { sha256Hex } from './format.js';
import {
  EXCLUDED_COLUMNS, OWNERSHIP, ROOT_TABLE, SECRET_COLUMNS, SECRET_NAME_ALLOW, SECRET_NAME_RE, excludedTables, globalTables, isRestorable, softReferences, stubEdges, tableGraph,
} from './ownership.js';

export interface Finding { severity: 'block' | 'review' | 'info'; code: string; message: string; table?: string; column?: string; count?: number; examples?: string[] }

export class ExportBlocked extends Error {
  constructor(public code: string, message: string, public findings: Finding[]) {
    super(message);
    this.name = 'ExportBlocked';
  }
}

export interface ExportRequest {
  connectionString: string;
  ssl?: boolean;
  tenantId: string;
  outPath: string;
  /** Required unless `allowPlain` (a Cloud export is always encrypted). */
  passphrase?: string;
  allowPlain?: boolean;
  kdf?: { m?: number; t?: number; p?: number };
  files: FilesSource;
  stageDir?: string;
  source: {
    edition: 'cloud' | 'simple' | 'network' | 'unknown';
    appVersion: string;
    lineage?: 'cloud' | 'standalone';
    /** Use when the exporter reads an isolated COPY whose database-level time zone setting was not carried by the dump. */
    databaseTimezone?: { zone: string; evidence: string };
  };
  toolVersion: string;
  fileConcurrency?: number;
  log?: (m: string) => void;
}

export interface ExportResult {
  outPath: string;
  bytes: number;
  contentHash: string;
  encrypted: boolean;
  manifest: ManifestInput & { entries: unknown };
  findings: Finding[];
  stats: { tables: number; rows: number; files: number; fileBytes: number; seconds: number };
}

type Row = Record<string, unknown>;
const q2 = (s: string) => `"${s.replace(/"/g, '""')}"`;

const TEXT_CAST = new Set(['numeric', 'real', 'double precision', 'bigint', 'timestamp without time zone', 'timestamp with time zone', 'date', 'time without time zone', 'time with time zone', 'interval', 'USER-DEFINED', 'uuid', 'ARRAY']);

/** Scrub secret-looking keys out of a settings document; returns what was removed. */
function scrubSettings(value: unknown, pathPrefix: string, removed: string[]): unknown {
  if (Array.isArray(value)) return value.map((v, i) => scrubSettings(v, `${pathPrefix}[${i}]`, removed));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_NAME_RE.test(k)) { removed.push(`${pathPrefix}.${k}`); continue; }
      out[k] = scrubSettings(v, `${pathPrefix}.${k}`, removed);
    }
    return out;
  }
  return value;
}

const tenantWhere = (table: string, lit: string): string => {
  const t = tableGraph(table);
  if (table === ROOT_TABLE) return `id = ${lit}`;
  if (t.link === 'tenant') return `tenant_id = ${lit}`;
  if (t.link === 'indirect') {
    const viaUser = t.parents.find((p) => p.table === 'users');
    if (viaUser) return `${q2(viaUser.col)} IN (SELECT id FROM users WHERE tenant_id = ${lit})`;
    const viaTenantParent = t.parents.find((p) => tableGraph(p.table).link === 'tenant');
    if (viaTenantParent) return `${q2(viaTenantParent.col)} IN (SELECT ${q2(viaTenantParent.refCol)} FROM ${q2(viaTenantParent.table)} WHERE tenant_id = ${lit})`;
  }
  throw new Error(`no tenant rule for ${table}`);
};

export function declaredTransformations(controls: ControlResult[]): DeclaredTransformation[] {
  const reserved = controls.find((c) => c.key === 'inventory.reserved')?.value ?? null;
  return [
    { id: 'tenant-remap', description: 'Every tenant_id becomes the destination shop; ids of all other records are kept.', tables: ['(all carried tables)'], rule: 'tenant_id := destination tenant id' },
    { id: 'tenant-identity', description: 'The shop profile is copied; the destination keeps its own id and slug.', tables: ['tenants'], rule: 'copy name, company, email, phone, address, timezone, brand colour; keep id and slug' },
    { id: 'auth-reset', description: 'Restored users are historical identities: they cannot sign in, carry no password, PIN or session; the setup-created owner stays the active local owner.', tables: ['users'], rule: 'password := NULL, pin := NULL, is_active := false, login_status := reset' },
    { id: 'reservation-reset', description: 'Stale stock reservations for cancelled/unsupported mobile orders are reset so they cannot hide stock (decision U1).', tables: ['shop_inventory'], rule: 'quantity_reserved := 0', sourceValue: reserved },
    { id: 'historical-shifts', description: 'Cloud counter shifts and terminals are restored as history; they are never the active Standalone shift or terminal.', tables: ['cashier_shifts', 'shop_terminals'], rule: 'mark restored rows historical; terminals inactive; device pairing fields reset' },
    { id: 'seed-replacement', description: 'The setup-seeded chart of accounts, branch, store, terminal and settings of the empty destination are replaced by the source records (their ids never appear in restored history).', tables: ['accounts', 'shop_branches', 'shop_warehouses', 'shop_terminals', 'pos_settings', 'pos_receipt_settings', 'shop_settings', 'shop_policies'], rule: 'delete seed rows, insert source rows' },
    { id: 'timestamps', description: 'Timestamps are copied verbatim. The restored database declares the source storage zone; surviving destination rows are re-expressed in it; the process runs in that zone.', tables: ['(all timestamp columns)'], rule: 'storage-zone-preserve/1' },
    { id: 'file-paths', description: 'Picture/file references become local /uploads paths of the carried, hash-verified files; a reference without a usable file becomes empty and is reported.', tables: FILE_COLUMNS.map((f) => f.table).filter((t, i, a) => a.indexOf(t) === i), rule: 'image_url := local path | NULL' },
    { id: 'schedules-inactive', description: 'Recurring items are restored inactive until the owner enables them.', tables: ['recurring_expenses'], rule: 'inactive' },
  ];
}

export async function exportShopBackup(req: ExportRequest): Promise<ExportResult> {
  const t0 = Date.now();
  const log = req.log ?? (() => undefined);
  if (!/^[A-Za-z0-9_\-]{1,128}$/.test(req.tenantId)) throw new ExportBlocked('BAD_TENANT', 'The tenant id is not valid.', []);
  if (req.passphrase == null && !req.allowPlain) throw new ExportBlocked('PASSPHRASE_REQUIRED', 'A shop backup that leaves the machine must be encrypted: a passphrase is required.', []);

  const client = new pg.Client({ connectionString: req.connectionString, ...(req.ssl ? { ssl: { rejectUnauthorized: false } } : {}) });
  await client.connect();
  const stager = new EntryStager(req.stageDir);
  const findings: Finding[] = [];
  const block = (code: string, message: string, extra: Partial<Finding> = {}) => findings.push({ severity: 'block', code, message, ...extra });
  const lit = client.escapeLiteral(req.tenantId);

  let controls: ControlResult[] = [];
  let anomalies: SourceAnomaly[] = [];
  const tableInfos: TableInfo[] = [];
  const exclusions: ExclusionSummary = { tables: [], columns: [], sourceOnly: [], files: [] };
  const fileRefs: FileRef[] = [];
  let totalRows = 0;
  let manifestInput: ManifestInput | null = null;
  let databaseTimezone = 'UTC';
  let businessZone = 'Asia/Karachi';
  let storageZoneEvidence = '';
  let takenAt = '';
  let snapshotId = '';

  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const q = async (sql: string, p?: any[]): Promise<any[]> => (await client.query(sql, p)).rows;

    // ---- 1. the snapshot, the source's own facts --------------------------------------------------------------------------------------
    const snap = (await q(`SELECT pg_current_snapshot()::text AS snap, now() AS started, current_setting('TimeZone') AS tz, version() AS ver`))[0];
    snapshotId = snap.snap;
    takenAt = new Date(snap.started).toISOString();
    const dbSetting = (await q(
      `SELECT split_part(s, '=', 2) AS z FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase, unnest(r.setconfig) s WHERE d.datname = current_database() AND r.setrole = 0 AND s ILIKE 'timezone=%' LIMIT 1`
    ))[0]?.z as string | undefined;
    const recorded = (await q(`SELECT to_regclass('public.db_conventions') IS NOT NULL AS has`))[0].has
      ? (await q(`SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`))[0]?.value as string | undefined
      : undefined;
    if (req.source.databaseTimezone) { databaseTimezone = req.source.databaseTimezone.zone; storageZoneEvidence = req.source.databaseTimezone.evidence; }
    else if (recorded) { databaseTimezone = recorded; storageZoneEvidence = 'db_conventions.timestamp_storage_timezone (recorded by migration 093)'; }
    else if (dbSetting) { databaseTimezone = dbSetting; storageZoneEvidence = 'database-level TimeZone setting'; }
    else { databaseTimezone = snap.tz; storageZoneEvidence = 'server default TimeZone (no database-level setting and no recorded convention)'; }
    if (/^(utc|etc\/utc|gmt|z|zulu)$/i.test(databaseTimezone)) databaseTimezone = 'UTC';
    // everything below renders instants in UTC; timestamp-without-zone values are read as text and never converted
    await client.query(`SET LOCAL TIME ZONE 'UTC'`);

    const srcTables = new Set<string>((await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).map((r) => r.table_name));
    const srcColsRows = await q(`SELECT table_name, column_name, data_type, column_default, is_nullable, numeric_precision, numeric_scale, character_maximum_length FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`);
    interface SrcCol { name: string; type: string; default: string | null; nullable: boolean; precision: number | null; scale: number | null; maxLength: number | null }
    const srcCols = new Map<string, SrcCol[]>();
    for (const r of srcColsRows) (srcCols.get(r.table_name) ?? srcCols.set(r.table_name, []).get(r.table_name)!).push({ name: r.column_name, type: r.data_type, default: r.column_default, nullable: r.is_nullable === 'YES', precision: r.numeric_precision == null ? null : Number(r.numeric_precision), scale: r.numeric_scale == null ? null : Number(r.numeric_scale), maxLength: r.character_maximum_length == null ? null : Number(r.character_maximum_length) });
    const adapterProofs: NonNullable<ManifestInput['adapterProofs']> = [];
    const migs: string[] = (await q(`SELECT name FROM schema_migrations ORDER BY name`)).map((r) => r.name);
    const level = migs.reduce((m, n) => Math.max(m, parseInt(n, 10) || 0), 0);
    const lineage: 'cloud' | 'standalone' = req.source.lineage ?? (srcTables.has('db_conventions') ? 'standalone' : 'cloud');
    const choice = selectAdapter(lineage, level);
    if (!choice.adapter) throw new ExportBlocked('NO_ADAPTER', choice.reason!, [{ severity: 'block', code: 'NO_ADAPTER', message: choice.reason! }]);
    const adapter: Adapter = choice.adapter;

    // ---- 2. the tenant root ------------------------------------------------------------------------------------------------------------
    const rootExists = (await q(`SELECT COUNT(*)::int AS n FROM tenants WHERE id = $1`, [req.tenantId]))[0].n;
    if (!rootExists) throw new ExportBlocked('TENANT_NOT_FOUND', 'The shop was not found in the source database.', [{ severity: 'block', code: 'TENANT_NOT_FOUND', message: 'tenant not found' }]);
    const tenantRow = (await q(`SELECT id, name, company_name, slug, timezone FROM tenants WHERE id = $1`, [req.tenantId]))[0];
    businessZone = normalizeShopTimezone(tenantRow.timezone);

    // ---- 3. schema understanding: unknown tables / columns / secrets ----------------------------------------------------------------
    const srcOnlyTables = new Map(adapter.sourceOnlyTables.map((t) => [t.name, t]));
    for (const t of srcTables) {
      if (CLASSIFICATION[t] || srcOnlyTables.has(t)) continue;
      block('UNKNOWN_SOURCE_TABLE', `The source has a table this backup does not know: ${t}. It is neither classified nor covered by the adapter.`, { table: t });
    }
    for (const sot of adapter.sourceOnlyTables) {
      if (!srcTables.has(sot.name)) continue;
      const hasTenant = srcCols.get(sot.name)!.some((c) => c.name === 'tenant_id');
      const n = hasTenant ? (await q(`SELECT COUNT(*)::int AS n FROM ${q2(sot.name)} WHERE tenant_id = $1`, [req.tenantId]))[0].n : 0;
      exclusions.sourceOnly.push({ kind: 'table', name: sot.name, proof: sot.handling === 'empty' ? `no rows for this shop (${n})` : `${n} row(s), Cloud-only feature, not carried` });
      if (sot.handling === 'empty' && n > 0) block('SOURCE_ONLY_TABLE_HAS_DATA', `The shop has ${n} row(s) in ${sot.name}, a table the Standalone schema cannot hold (${sot.reason}).`, { table: sot.name, count: n });
      if (sot.handling === 'exclude') exclusions.tables.push({ name: sot.name, class: 'EXCLUDE', rows: n, reason: sot.reason });
    }

    interface Plan { table: string; select: string[]; exportCols: string[]; types: Record<string, string>; absent: string[]; sourceOnly: string[] }
    const plans = new Map<string, Plan>();
    const absentTables: string[] = [];
    for (const table of OWNERSHIP.order) {
      if (!srcTables.has(table)) { absentTables.push(table); continue; }
      const target = tableGraph(table).columns.map((c) => c.name);
      const source = srcCols.get(table)!;
      const secret = new Set((SECRET_COLUMNS[table] ?? []).map((s) => s.column));
      const dropped = new Set((EXCLUDED_COLUMNS[table] ?? []).map((s) => s.column));
      const exportCols: string[] = [];
      const sourceOnly: string[] = [];
      for (const c of source) {
        if (!target.includes(c.name)) {
          sourceOnly.push(c.name);
          const rule = adapter.sourceOnlyColumns.find((s) => s.table === table && s.column === c.name);
          if (!rule) { block('UNKNOWN_SOURCE_COLUMN', `${table}.${c.name} exists in the source and the adapter does not know it (the source changed after the adapter was written).`, { table, column: c.name }); continue; }
          if (rule.proof === 'default') {
            const g = defaultGuardSql(table, c.name, c.default);
            if ('error' in g) { block('SOURCE_ONLY_COLUMN_UNPROVEN', g.error, { table, column: c.name }); continue; }
            const n = (await q(g.sql, [req.tenantId]))[0].n;
            exclusions.sourceOnly.push({ kind: 'column', name: `${table}.${c.name}`, proof: n === 0 ? 'every row holds the column default' : `${n} row(s) hold other values` });
            if (n > 0) block('SOURCE_ONLY_DATA', `${table}.${c.name} holds data (${n} row(s)) that the Standalone schema cannot hold; the backup refuses to drop it silently.`, { table, column: c.name, count: n });
          } else {
            const n = (await q(`SELECT COUNT(*)::int AS n FROM ${q2(table)} WHERE tenant_id = $1 AND ${q2(c.name)} IS NOT NULL`, [req.tenantId]))[0].n;
            exclusions.columns.push({ table, column: c.name, reason: `${rule.reason} (${n} row(s) carried a value)` });
          }
          continue;
        }
        if (secret.has(c.name)) { exclusions.columns.push({ table, column: c.name, reason: SECRET_COLUMNS[table].find((s) => s.column === c.name)!.reason }); continue; }
        if (dropped.has(c.name)) { exclusions.columns.push({ table, column: c.name, reason: EXCLUDED_COLUMNS[table].find((s) => s.column === c.name)!.reason }); continue; }
        if (SECRET_NAME_RE.test(c.name) && !SECRET_NAME_ALLOW.has(`${table}.${c.name}`)) { block('SECRET_COLUMN', `${table}.${c.name} looks like an authentication secret and is not allow-listed.`, { table, column: c.name }); continue; }
        exportCols.push(c.name);
        // the shared column must load into the Standalone column without changing a value: precision, nullability, length
        const tc = tableGraph(table).columns.find((x) => x.name === c.name)!;
        const where = tenantWhere(table, lit);
        const fmt = (p: number | null, s: number | null) => (p == null ? 'numeric' : `numeric(${p},${s ?? 0})`);
        if (tc.type === 'numeric' && c.type === 'numeric') {
          const narrowed = tc.precision != null && (c.precision == null || tc.precision < c.precision || (tc.scale ?? 0) < (c.scale ?? 0));
          if (narrowed) {
            const ts = tc.scale ?? 0;
            const n = (await q(`SELECT COUNT(*)::int AS n FROM ${q2(table)} WHERE ${where} AND ${q2(c.name)} IS NOT NULL AND (${q2(c.name)} <> round(${q2(c.name)}, ${ts}) OR abs(${q2(c.name)}) >= power(10::numeric, ${tc.precision! - ts}))`))[0].n;
            adapterProofs.push({ kind: 'narrowing', column: `${table}.${c.name}`, source: fmt(c.precision, c.scale), target: fmt(tc.precision, tc.scale), proof: n === 0 ? 'no value of this shop changes when loaded into the narrower column' : `${n} value(s) would change` });
            if (n > 0) block('VALUE_WOULD_BE_ALTERED', `${table}.${c.name} is ${fmt(c.precision, c.scale)} in the source and ${fmt(tc.precision, tc.scale)} in the Standalone schema, and ${n} value(s) of this shop would be rounded or rejected. Nothing is changed silently.`, { table, column: c.name, count: n });
          }
        }
        if (!tc.nullable && c.nullable) {
          const n = (await q(`SELECT COUNT(*)::int AS n FROM ${q2(table)} WHERE ${where} AND ${q2(c.name)} IS NULL`))[0].n;
          adapterProofs.push({ kind: 'nullability', column: `${table}.${c.name}`, source: 'nullable', target: 'NOT NULL', proof: n === 0 ? 'no row of this shop is NULL' : `${n} row(s) are NULL` });
          if (n > 0) block('NULL_NOT_ALLOWED', `${table}.${c.name} may be empty in the source but not in the Standalone schema, and ${n} row(s) of this shop are empty.`, { table, column: c.name, count: n });
        }
        if (tc.maxLength != null && (c.maxLength == null || c.maxLength > tc.maxLength)) {
          const n = (await q(`SELECT COUNT(*)::int AS n FROM ${q2(table)} WHERE ${where} AND length(${q2(c.name)}) > ${tc.maxLength}`))[0].n;
          adapterProofs.push({ kind: 'length', column: `${table}.${c.name}`, source: c.maxLength == null ? 'text' : `varchar(${c.maxLength})`, target: `varchar(${tc.maxLength})`, proof: n === 0 ? 'no value is longer' : `${n} value(s) are longer` });
          if (n > 0) block('VALUE_TOO_LONG', `${table}.${c.name} has ${n} value(s) longer than the Standalone column allows.`, { table, column: c.name, count: n });
        }
      }
      const types: Record<string, string> = {};
      for (const c of source) types[c.name] = c.type;
      const sel = exportCols.map((c) => (TEXT_CAST.has(types[c]) ? `${q2(c)}::text AS ${q2(c)}` : q2(c)));
      plans.set(table, { table, select: sel, exportCols, types, absent: target.filter((c) => !source.some((s) => s.name === c)), sourceOnly });
    }
    if (findings.some((f) => f.severity === 'block')) throw new ExportBlocked('SCHEMA_NOT_UNDERSTOOD', 'The source schema cannot be backed up safely.', findings);

    // ---- 4. the walk ---------------------------------------------------------------------------------------------------------------------
    const softRefs = softReferences();
    const needIds = new Set<string>();
    for (const t of OWNERSHIP.order) for (const p of tableGraph(t).parents) needIds.add(p.table);
    for (const s of softRefs) if (s.targets !== 'opaque') for (const t of s.targets) needIds.add(t);
    const ids = new Map<string, Set<string>>();
    const softSeen = new Map<string, Map<string, string>>(); // table.column -> value -> first child row id
    const edgeMissing = new Map<string, Map<string, string>>(); // table.column>parent -> value -> child id
    const stubSeen = new Map<string, Set<string>>();
    const stubTargets = new Set(stubEdges().map((e) => `${e.table}.${e.column}`));
    const fileCols = new Map<string, string[]>();
    for (const f of FILE_COLUMNS) (fileCols.get(f.table) ?? fileCols.set(f.table, []).get(f.table)!).push(f.column);
    const removedSettings: string[] = [];

    for (const table of OWNERSHIP.order) {
      const plan = plans.get(table);
      if (!plan) continue;
      const g = tableGraph(table);
      const pkOrder = g.pk.length ? ` ORDER BY ${g.pk.map(q2).join(', ')}` : '';
      const inner = `SELECT ${plan.select.join(', ')} FROM ${q2(table)} WHERE ${tenantWhere(table, lit)}${pkOrder}`;
      const cursor = `fbc_${table.replace(/[^a-z0-9_]/gi, '')}`;
      await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT row_to_json(x)::text AS j FROM (${inner}) x`);
      const w = await stager.openWriter(`data/${table}.ndjson`, 'data');
      const hasId = g.pk.length === 1 && g.pk[0] === 'id';
      const idSet = needIds.has(table) && hasId ? (ids.get(table) ?? ids.set(table, new Set()).get(table)!) : null;
      const selfValues: { col: string; refCol: string; value: string; child: string }[] = [];
      let rows = 0;
      for (;;) {
        const batch = (await client.query(`FETCH 2000 FROM ${cursor}`)).rows as { j: string }[];
        if (!batch.length) break;
        for (const r of batch) {
          let line = r.j;
          let row = JSON.parse(line) as Row;
          if (table === 'tenants' && row.settings != null) {
            const settings = typeof row.settings === 'string' ? JSON.parse(row.settings as string) : row.settings;
            const scrubbed = scrubSettings(settings, 'settings', removedSettings);
            if (removedSettings.length) { row = { ...row, settings: typeof row.settings === 'string' ? JSON.stringify(scrubbed) : scrubbed }; line = JSON.stringify(row); }
          }
          const childId = hasId ? String(row.id) : `${table}#${rows}`;
          if (idSet) idSet.add(String(row.id));
          for (const p of g.parents) {
            const v = row[p.col];
            if (v == null || v === '') continue;
            const key = `${table}.${p.col}`;
            if (p.table === table) { selfValues.push({ col: p.col, refCol: p.refCol, value: String(v), child: childId }); continue; }
            if (stubTargets.has(key)) { (stubSeen.get(key) ?? stubSeen.set(key, new Set()).get(key)!).add(String(v)); continue; }
            const parentIds = ids.get(p.table);
            if (p.refCol === 'id' && parentIds && !parentIds.has(String(v))) {
              const ek = `${key}>${p.table}`;
              (edgeMissing.get(ek) ?? edgeMissing.set(ek, new Map()).get(ek)!).set(String(v), childId);
            }
          }
          for (const sc of g.softRefs) {
            const v = row[sc];
            if (v == null || v === '') continue;
            const k = `${table}.${sc}`;
            const m = softSeen.get(k) ?? softSeen.set(k, new Map()).get(k)!;
            if (!m.has(String(v))) m.set(String(v), childId);
          }
          for (const col of fileCols.get(table) ?? []) {
            const v = row[col];
            if (typeof v === 'string' && v.trim()) fileRefs.push({ table, column: col, rowId: childId, value: v });
          }
          await w.write(line + '\n');
          rows += 1;
        }
      }
      await client.query(`CLOSE ${cursor}`);
      if (idSet) for (const sv of selfValues) if (!idSet.has(sv.value)) { const ek = `${table}.${sv.col}>${table}`; (edgeMissing.get(ek) ?? edgeMissing.set(ek, new Map()).get(ek)!).set(sv.value, sv.child); }
      const entry = await w.end();
      totalRows += rows;
      tableInfos.push({ name: table, class: g.class as 'EXACT' | 'TRANSFORM', rows, columns: plan.exportCols, entry: entry.name, sha256: entry.sha256, bytes: entry.size });
      log(`  ${table}: ${rows} rows`);
    }

    // ---- 5. closure: every reference must resolve inside the export set; strangers are looked up in other shops -------------------------
    const violations: Finding[] = [];
    const anomalyExtra: SourceAnomaly[] = [];
    const lookup = async (table: string, values: string[]): Promise<Map<string, string | null>> => {
      const out = new Map<string, string | null>();
      if (!srcTables.has(table) || !srcCols.get(table)!.some((c) => c.name === 'id')) return out;
      const hasTenant = srcCols.get(table)!.some((c) => c.name === 'tenant_id');
      for (let i = 0; i < values.length; i += 1000) {
        const rows = await q(`SELECT id, ${hasTenant ? 'tenant_id' : 'NULL::text AS tenant_id'} FROM ${q2(table)} WHERE id = ANY($1::text[])`, [values.slice(i, i + 1000)]);
        for (const r of rows) out.set(String(r.id), r.tenant_id as string | null);
      }
      return out;
    };
    for (const [ek, missing] of edgeMissing) {
      const parent = ek.split('>')[1];
      const found = await lookup(parent, [...missing.keys()]);
      const strangers = [...missing].filter(([v]) => found.has(v) && found.get(v) !== req.tenantId);
      const gone = [...missing].filter(([v]) => !found.has(v));
      const sameTenant = [...missing].filter(([v]) => found.get(v) === req.tenantId);
      if (strangers.length) violations.push({ severity: 'block', code: 'ISOLATION_VIOLATION', message: `${ek.split('>')[0]} points at ${strangers.length} record(s) of ${parent} that belong to another shop.`, table: ek.split('.')[0], column: ek.split('>')[0].split('.')[1], count: strangers.length, examples: strangers.slice(0, 5).map(([v, c]) => `row ${c} -> ${v}`) });
      if (sameTenant.length) violations.push({ severity: 'block', code: 'MISSING_PARENT', message: `${ek.split('>')[0]} points at ${sameTenant.length} ${parent} record(s) of this shop that are not in the export set.`, table: ek.split('.')[0], count: sameTenant.length, examples: sameTenant.slice(0, 5).map(([v, c]) => `row ${c} -> ${v}`) });
      if (gone.length) violations.push({ severity: 'block', code: 'DANGLING_REFERENCE', message: `${ek.split('>')[0]} points at ${gone.length} ${parent} record(s) that do not exist.`, table: ek.split('.')[0], count: gone.length, examples: gone.slice(0, 5).map(([v, c]) => `row ${c} -> ${v}`) });
    }
    for (const s of softRefs) {
      if (s.targets === 'opaque') continue;
      const seen = softSeen.get(`${s.table}.${s.column}`);
      if (!seen || !seen.size) continue;
      const targets = s.targets;
      const unresolved = [...seen].filter(([v]) => !targets.some((t) => ids.get(t)?.has(v)));
      if (!unresolved.length) continue;
      const values = unresolved.map(([v]) => v);
      const hits = new Map<string, { table: string; tenant: string | null }>();
      for (const t of targets) {
        // a carried target's ids are already complete: only strangers/excluded tables can still hold the value
        const found = await lookup(t, values.filter((v) => !hits.has(v)));
        for (const [v, ten] of found) if (!hits.has(v)) hits.set(v, { table: t, tenant: ten });
      }
      const strangers = unresolved.filter(([v]) => hits.has(v) && hits.get(v)!.tenant !== req.tenantId);
      const excluded = unresolved.filter(([v]) => hits.has(v) && hits.get(v)!.tenant === req.tenantId);
      const dangling = unresolved.filter(([v]) => !hits.has(v));
      if (strangers.length) violations.push({ severity: 'block', code: 'ISOLATION_VIOLATION', message: `${s.table}.${s.column} (${s.polymorphic ? 'polymorphic' : 'soft'} reference) points at ${strangers.length} record(s) of another shop.`, table: s.table, column: s.column, count: strangers.length, examples: strangers.slice(0, 5).map(([v, c]) => `row ${c} -> ${hits.get(v)!.table}:${v}`) });
      if (excluded.length) anomalyExtra.push({ code: 'REFERENCE_TO_EXCLUDED_RECORD', description: `${s.table}.${s.column} references records of excluded Cloud-only tables (the reference value is kept, the record is not)`, count: excluded.length, detail: { column: `${s.table}.${s.column}`, byTable: Object.fromEntries([...new Set(excluded.map(([v]) => hits.get(v)!.table))].map((t) => [t, excluded.filter(([v]) => hits.get(v)!.table === t).length])) } });
      if (dangling.length) anomalyExtra.push({ code: 'DANGLING_SOFT_REFERENCE', description: `${s.table}.${s.column} references ids that exist in no table (documents that no longer exist; preserved as they are)`, count: dangling.length, detail: { column: `${s.table}.${s.column}` } });
    }
    for (const [key, values] of stubSeen) violations.push({ severity: 'block', code: 'MOBILE_STUB_REQUIRED', message: `${key} points at ${values.size} Cloud-only record(s) that would need a historical stub; stubs are not implemented yet.`, table: key.split('.')[0], column: key.split('.')[1], count: values.size });
    if (violations.length) throw new ExportBlocked(violations.some((v) => v.code === 'ISOLATION_VIOLATION') ? 'ISOLATION_VIOLATION' : 'RELATIONSHIPS_NOT_CLOSED', 'The export set is not closed: a record of this shop points outside it.', [...findings, ...violations]);

    // ---- 6. exclusions, controls, anomalies (same snapshot) -----------------------------------------------------------------------------
    for (const table of excludedTables()) {
      if (!srcTables.has(table)) continue;
      const g = tableGraph(table);
      let n = 0;
      try {
        const where = (() => {
          if (g.link === 'tenant') return `tenant_id = ${lit}`;
          const p = g.parents.find((x) => tableGraph(x.table).link === 'tenant');
          return p ? `${q2(p.col)} IN (SELECT ${q2(p.refCol)} FROM ${q2(p.table)} WHERE tenant_id = ${lit})` : null;
        })();
        if (where) n = (await q(`SELECT COUNT(*)::int AS n FROM ${q2(table)} WHERE ${where}`))[0].n;
      } catch { n = 0; }
      exclusions.tables.push({ name: table, class: g.class as 'EXCLUDE' | 'RESET', rows: n, reason: CLASSIFICATION[table][1] + ': ' + CLASSIFICATION[table][2].split('.')[0] });
    }
    for (const table of globalTables()) exclusions.tables.push({ name: table, class: 'GLOBAL', rows: 0, reason: 'platform table: never read' });
    exclusions.tables.sort((a, b) => a.name.localeCompare(b.name));
    // files of excluded features
    const promo = (await q(`SELECT home_promo_slides AS s FROM tenant_branding WHERE tenant_id = $1`, [req.tenantId]).catch(() => []))[0]?.s;
    if (promo) { try { const n = (JSON.parse(promo) as any[]).filter((x) => x?.image_url).length; if (n) exclusions.files.push({ feature: 'mobile-app home slides', count: n, reason: 'Cloud-only content (tenant_branding.home_promo_slides is not carried)' }); } catch { /* not JSON */ } }
    for (const [feature, sql] of [['voice orders audio', `SELECT COUNT(*)::int AS n FROM voice_orders WHERE tenant_id = $1 AND audio_url IS NOT NULL`], ['customer feedback attachments', `SELECT COUNT(*)::int AS n FROM feedback_attachments WHERE tenant_id = $1`]] as const) {
      const n = srcTables.has(feature.startsWith('voice') ? 'voice_orders' : 'feedback_attachments') ? (await q(sql, [req.tenantId]))[0].n : 0;
      if (n) exclusions.files.push({ feature, count: n, reason: 'excluded Cloud-only feature' });
    }
    for (const s of removedSettings) exclusions.columns.push({ table: 'tenants', column: s, reason: 'secret-looking key removed from the shop settings document' });

    controls = await runControls(q, { tenantId: req.tenantId, storageZone: databaseTimezone, businessZone, absentTables: new Set(absentTables) });
    anomalies = [...(await computeAnomalies(q, req.tenantId)), ...anomalyExtra];
    await client.query('COMMIT');

    // ---- 7. files (the database transaction is over; only the files named by exported rows are fetched) ---------------------------------
    const byPath = new Map<string, FileRecord>();
    for (const ref of fileRefs) {
      const n = normalizeFileRef(ref.value);
      if ('reason' in n) {
        const key = `rejected:${ref.value}`;
        const rec = byPath.get(key) ?? { logicalPath: ref.value, status: 'rejected' as const, reason: n.reason, originalExtension: '', originalHosts: [], owners: [] };
        rec.owners.push({ table: ref.table, column: ref.column, rowId: ref.rowId });
        byPath.set(key, rec);
        continue;
      }
      const rec = byPath.get(n.logicalPath) ?? { logicalPath: n.logicalPath, status: 'missing' as const, originalExtension: (n.logicalPath.split('.').pop() ?? '').toLowerCase(), originalHosts: [], owners: [] };
      if (n.host && !rec.originalHosts.includes(n.host)) rec.originalHosts.push(n.host);
      rec.owners.push({ table: ref.table, column: ref.column, rowId: ref.rowId });
      byPath.set(n.logicalPath, rec);
    }
    const records = [...byPath.values()];
    const todo = records.filter((r) => r.status === 'missing');
    const stagedHashes = new Map<string, string>();
    let fileBytes = 0;
    const conc = req.fileConcurrency ?? 8;
    let next = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= todo.length) return;
        const rec = todo[i];
        const res = await req.files.fetch(rec.logicalPath);
        if ('missing' in res) { rec.status = 'missing'; rec.reason = res.missing; }
        else {
          const sn = sniffFile(res.data);
          if (!sn) { rec.status = 'rejected'; rec.reason = 'unrecognised file type (not a picture or PDF)'; }
          else if (!sn.intact) { rec.status = 'corrupt'; rec.reason = `damaged ${sn.ext} (cut off or truncated)`; rec.ext = sn.ext; rec.mediaType = sn.mediaType; }
          else {
            const sha = sha256Buf(res.data);
            rec.status = 'included'; rec.sha256 = sha; rec.size = res.data.length; rec.ext = sn.ext; rec.mediaType = sn.mediaType; rec.entry = contentEntryName(sha, sn.ext);
            if (!stagedHashes.has(sha)) {
              stagedHashes.set(sha, rec.entry);
              await stager.addBuffer(rec.entry, 'file', res.data);
              fileBytes += res.data.length;
            }
          }
        }
        done += 1;
        if (done % 200 === 0) log(`  files: ${done}/${todo.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, Math.max(todo.length, 1)) }, worker));
    records.sort((a, b) => (a.logicalPath < b.logicalPath ? -1 : 1));
    await stager.addBuffer('files.ndjson', 'files-index', records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
    const included = records.filter((r) => r.status === 'included');
    const uniqueHashes = [...new Set(included.map((r) => r.sha256!))].sort();
    const filesControl = { count: uniqueHashes.length, bytes: fileBytes, sha256OfSortedHashes: sha256Hex(Buffer.from(uniqueHashes.join('\n'))), references: fileRefs.length, missing: records.filter((r) => r.status !== 'included').length };
    for (const bad of records.filter((r) => r.status !== 'included')) findings.push({ severity: 'info', code: `FILE_${bad.status.toUpperCase()}`, message: `${bad.logicalPath}: ${bad.reason}`, count: bad.owners.length });

    // ---- 8. the schema record, controls, manifest ---------------------------------------------------------------------------------------
    await stager.addJson('data/_schema.json', 'schema', {
      adapter: { id: adapter.id, version: adapter.version },
      tables: Object.fromEntries([...plans.values()].map((p) => [p.table, { columns: p.exportCols.map((c) => ({ name: c, type: p.types[c] })), sourceOnly: p.sourceOnly, absentInSource: p.absent }])),
      absentTables,
    });
    const doc: ControlsDocument = { schema: 'myshop-controls/1', tenantId: req.tenantId, takenAt, storageZone: databaseTimezone, businessZone, controls, files: filesControl };
    const controlsEntry = await stager.addJson('controls.json', 'controls', doc);

    manifestInput = {
      kind: 'shop',
      createdAt: new Date().toISOString(),
      creator: { zone: Intl.DateTimeFormat().resolvedOptions().timeZone || os.platform(), tool: 'myshop-full-backup', toolVersion: req.toolVersion },
      source: {
        edition: req.source.edition, appVersion: req.source.appVersion,
        schema: { lineage, migrationLevel: level, migrationCount: migs.length, migrationNamesHash: sha256Hex(Buffer.from(migs.join('\n'))) },
        databaseTimezone, databaseTimezoneEvidence: storageZoneEvidence,
        businessTimezone: businessZone, businessTimezoneRaw: tenantRow.timezone ?? null,
        shop: { id: tenantRow.id, name: tenantRow.name, companyName: tenantRow.company_name ?? null, slug: tenantRow.slug ?? null },
        serverVersion: String(snap.ver).split(' on ')[0],
      },
      timestampPolicy: { id: 'storage-zone-preserve', version: 1, storageZone: databaseTimezone, businessZone },
      adapter: { id: adapter.id, version: adapter.version },
      snapshot: { id: snapshotId, takenAt, isolation: 'repeatable read', readOnly: true },
      tables: tableInfos,
      files: { count: filesControl.count, bytes: filesControl.bytes, references: filesControl.references, missing: records.filter((r) => r.status === 'missing').length, corrupt: records.filter((r) => r.status === 'corrupt').length, rejected: records.filter((r) => r.status === 'rejected').length },
      adapterProofs,
      controlsSummary: Object.fromEntries(controls.map((c) => [c.key, c.value])),
      exclusions,
      transformations: declaredTransformations(controls),
      anomalies,
      controls: { entry: controlsEntry.name, sha256: controlsEntry.sha256 },
    };

    // ---- 9. assemble ---------------------------------------------------------------------------------------------------------------------
    const written = await writeBackup(req.outPath, manifestInput, stager.entries, { passphrase: req.passphrase, kdf: req.kdf });
    return {
      outPath: written.path, bytes: written.bytes, contentHash: written.contentHash, encrypted: written.encrypted,
      manifest: { ...manifestInput, entries: stager.entries.map(({ name, kind, size, sha256 }) => ({ name, kind, size, sha256 })) } as any,
      findings,
      stats: { tables: tableInfos.length, rows: totalRows, files: filesControl.count, fileBytes, seconds: Math.round((Date.now() - t0) / 100) / 10 },
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end().catch(() => undefined);
    stager.cleanup();
    void isRestorable; void ALLOWED_UPLOAD_DIRS;
  }
}
