/**
 * Full Shop Restore, part 1: PREVIEW and STAGING (FB-4). Nothing in the live shop changes here.
 *
 *   verify → decrypt → stage → schema/version adapter → isolation validation → relationship validation → file verification → control reconciliation
 *
 * The backup is streamed (decrypted and hash-checked entry by entry) into a STAGING SCHEMA of the destination database: tables created LIKE
 * the live ones, no constraints, no triggers, nothing the live application can see. The declared transformations are applied there (tenant
 * remap, authentication reset, stale reservation reset, historical markers, file paths), and every check runs against the staged copy:
 * tenant uniformity, every foreign key and soft reference, every file, and EVERY control total of the snapshot, recomputed with the same SQL.
 * Any failure ends the run with the live shop untouched; activation (restoreActivate.ts) only starts from a staging that passed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { ADAPTERS } from './adapters.js';
import { BackupError } from './errors.js';
import { openBackup, inspectHeader, type BackupReader } from './container.js';
import { compareControls, runControls, type ControlDifference, type ControlResult, type ControlsDocument } from './controls.js';
import { declaredTransformations, type Finding } from './exporter.js';
import type { FileRecord } from './files.js';
import type { DeclaredTransformation, Manifest } from './format.js';
import { inspectDestination, type DestinationFacts } from './restoreDestination.js';
import { OWNERSHIP, isRestorable, restorableTables, softReferences, stubEdges, tableGraph } from './ownership.js';

export class RestoreBlocked extends Error {
  constructor(public code: string, message: string, public findings: Finding[] = []) {
    super(message);
    this.name = 'RestoreBlocked';
  }
}

export interface RestoreEnv {
  connectionString: string;
  ssl?: boolean;
  /** Work area for staged files and the intent journal: <dataRoot>/restore/<id>/. */
  dataRoot: string;
  /** The destination's `uploads` folder. */
  uploadsRoot: string;
  actor: { id: string; name?: string };
  /** The mandatory pre-restore backup (database + pictures). Activation does not start without it. */
  preRestoreBackup?: () => Promise<{ filename: string }>;
  log?: (m: string) => void;
}

export interface RestoreDecisions {
  /** The owner has seen which restored historical users share a user name with an account of this shop and accepts the listed renaming. */
  acknowledgeUserCollisions?: boolean;
  /** The shop already holds business data: the owner has seen what will be replaced and confirms that the backup REPLACES it (no merge). */
  acknowledgeReplace?: boolean;
}

export interface UserPlan { sourceUserId: string; username: string; name: string; role: string | null; collidesWith: 'owner' | 'user' | null; willBecome: string }

const KNOWN_TRANSFORMATIONS = new Set(declaredTransformations([]).map((t) => t.id));

const pgClient = (env: RestoreEnv) => new pg.Client({ connectionString: env.connectionString, ...(env.ssl ? { ssl: { rejectUnauthorized: false } } : {}) });
const qOf = (c: pg.Client) => async (sql: string, p?: any[]): Promise<any[]> => (await c.query(sql, p)).rows;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

// ---- compatibility (Preview, before any write) ---------------------------------------------------------------------------------------------

export function checkCompatibility(m: Manifest): Finding[] {
  const out: Finding[] = [];
  const block = (code: string, message: string, extra: Partial<Finding> = {}) => out.push({ severity: 'block', code, message, ...extra });
  if (m.kind !== 'shop') block('WRONG_BACKUP_KIND', `This is a ${m.kind} backup; this restore reads shop backups.`);
  if (m.timestampPolicy.id !== 'storage-zone-preserve' || m.timestampPolicy.version !== 1) block('UNKNOWN_TIMESTAMP_POLICY', `The backup uses the timestamp policy ${m.timestampPolicy.id}/${m.timestampPolicy.version}, which this MyShop does not know.`);
  const ad = m.adapter ? ADAPTERS.find((a) => a.id === m.adapter!.id && a.version === m.adapter!.version) : null;
  if (!ad) block('UNKNOWN_ADAPTER', 'The backup was made from a source schema that this MyShop has no adapter for; update MyShop first.');
  else if (m.source.schema.lineage !== ad.lineage || m.source.schema.migrationLevel < ad.minLevel || m.source.schema.migrationLevel > ad.maxLevel) block('ADAPTER_MISMATCH', 'The source schema level does not match the adapter named in the backup.');
  for (const t of m.tables) {
    if (!isRestorable(t.name)) { block('UNKNOWN_TABLE', `The backup carries a table this MyShop does not restore: ${t.name}.`, { table: t.name }); continue; }
    const target = new Set(tableGraph(t.name).columns.map((c) => c.name));
    for (const c of t.columns) if (!target.has(c)) block('UNKNOWN_COLUMN', `The backup carries ${t.name}.${c}, which this MyShop's schema does not have.`, { table: t.name, column: c });
  }
  for (const tr of m.transformations) if (!KNOWN_TRANSFORMATIONS.has(tr.id)) block('UNKNOWN_TRANSFORMATION', `The backup declares a transformation this MyShop does not know: ${tr.id}.`);
  return out;
}

// ---- Preview -------------------------------------------------------------------------------------------------------------------------------

export interface RestorePreview {
  file: { encrypted: boolean; bytes: number; formatVersion: number };
  /** Preview reads the manifest only: the contents are verified in staging. */
  verified: false;
  backup: {
    shop: Manifest['source']['shop']; createdAt: string; contentHash: string; kind: string; source: Manifest['source']; timestampPolicy: Manifest['timestampPolicy'];
    adapter: Manifest['adapter']; snapshot: Manifest['snapshot']; tables: number; rows: number;
  };
  destination: {
    shop: string; owner: string; schemaLevel: number; storageZone: string; businessZone: string; seedOnly: boolean;
    /** Business data that this restore REPLACES (empty for a freshly set-up shop), with the figures of the shop as it is now, keyed like `contents`. */
    hasBusinessData: boolean; replaces: { table: string; count: number }[]; uploadFiles: number; previousRestores: number; localUsers: number;
  };
  contents: Record<string, string | number>;
  /** The same figures as `contents`, for the shop as it is NOW (only when it holds business data). */
  current: Record<string, string | number>;
  files: Manifest['files'];
  exclusions: Manifest['exclusions'];
  transformations: DeclaredTransformation[];
  anomalies: Manifest['anomalies'];
  adapterProofs: NonNullable<Manifest['adapterProofs']>;
  users: UserPlan[];
  timezone: { sourceStorageZone: string; sourceBusinessZone: string; destinationStorageZoneBefore: string; destinationWillDeclare: string; rule: string };
  findings: Finding[];
  requiredAcknowledgements: string[];
  canRestore: boolean;
}

const sv = (m: Manifest, key: string): string => m.controlsSummary?.[key] ?? '';

/** The figures of the Preview: label -> control key (numeric ones are counts). The same list reads the backup and the shop as it is now. */
const FIGURES: { label: string; key: string; count?: boolean }[] = [
  { label: 'SKUs', key: 'products.count', count: true }, { label: 'Active SKUs', key: 'products.active', count: true },
  { label: 'Stock quantity on hand', key: 'inventory.quantity' }, { label: 'Stock value (reported basis)', key: 'inventory.value_reported' },
  { label: 'Inventory movements', key: 'movements.count', count: true }, { label: 'Batches', key: 'batches.count', count: true },
  { label: 'Suppliers', key: 'suppliers.count', count: true }, { label: 'Purchase bills', key: 'bills.count', count: true }, { label: 'Supplier balances due', key: 'bills.balance_due' },
  { label: 'Supplier payments', key: 'supplier_payments.count', count: true },
  { label: 'Customers', key: 'contacts.count', count: true }, { label: 'Khata outstanding', key: 'khata.outstanding' }, { label: 'Customer receipts (khata credits)', key: 'khata.credit' },
  { label: 'Sales invoices', key: 'sales.count', count: true }, { label: 'Sales total', key: 'sales.grand_total' }, { label: 'Sales returns', key: 'returns.count', count: true },
  { label: 'Expenses', key: 'expenses.count', count: true }, { label: 'Expenses total', key: 'expenses.amount' },
  { label: 'Journal entries', key: 'journals.count', count: true }, { label: 'Ledger debits', key: 'ledger.debit' }, { label: 'Ledger credits', key: 'ledger.credit' },
  { label: 'Shifts (restored as history)', key: 'rows.cashier_shifts', count: true }, { label: 'Terminals (restored as history)', key: 'terminals.count', count: true },
  { label: 'Reserved quantity (reset to 0)', key: 'inventory.reserved' },
];

/** The shop-facing figures of the Preview, from the controls the backup carries (no database read of the source: there is none). */
export function previewContents(m: Manifest): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const put = (label: string, v: string | number) => { out[label] = v; };
  for (const f of FIGURES) {
    put(f.label, f.count ? Number(sv(m, f.key) || 0) : sv(m, f.key));
    if (f.label === 'Stock value (reported basis)') { /* pictures follow the stock block in the order the screen reads them */ }
    if (f.label === 'Active SKUs') {
      put('Product pictures found', m.files.count); put('Picture references', m.files.references ?? 0);
      put('Pictures missing / damaged / refused', `${m.files.missing ?? 0} / ${m.files.corrupt ?? 0} / ${m.files.rejected ?? 0}`);
    }
  }
  return out;
}

/** The same figures for the shop as it is now (same named SQL as the controls of a backup, run on this database). */
export async function currentContents(q: (sql: string, p?: any[]) => Promise<any[]>, facts: DestinationFacts, keptUserIds: string[]): Promise<Record<string, string | number>> {
  const rs = await runControls(q, { tenantId: facts.tenantId, storageZone: facts.storageZone, businessZone: facts.businessZone, ignoreUsers: keptUserIds });
  const val = (k: string) => rs.find((c) => c.key === k)?.value ?? '0';
  const out: Record<string, string | number> = {};
  for (const f of FIGURES) {
    out[f.label] = f.count ? Number(val(f.key) || 0) : String(val(f.key));
    if (f.label === 'Active SKUs') out['Product pictures found'] = facts.uploadFiles;
  }
  return out;
}

export function planUsers(local: { username: string }[], users: { id: string; username: string; name: string; role: string | null }[], taken: Set<string>, ownerName?: string): UserPlan[] {
  const used = new Set([...taken].map((x) => x.toLowerCase()));
  for (const l of local) used.add(l.username.toLowerCase());
  const localNames = new Set(local.map((l) => l.username.toLowerCase()));
  return users.map((u) => {
    const collides = localNames.has(u.username.toLowerCase());
    let willBecome = u.username;
    if (collides) {
      willBecome = `${u.username}~cloud`;
      for (let i = 2; used.has(willBecome.toLowerCase()) || users.some((o) => o.id !== u.id && o.username.toLowerCase() === willBecome.toLowerCase()); i++) willBecome = `${u.username}~cloud${i}`;
      used.add(willBecome.toLowerCase());
    }
    return { sourceUserId: u.id, username: u.username, name: u.name, role: u.role, collidesWith: collides ? (ownerName && u.username.toLowerCase() === ownerName.toLowerCase() ? 'owner' : 'user') : null, willBecome };
  });
}

/** Read what a Preview needs from the file: the manifest and the few small entries before the big tables. Nothing is written anywhere. */
export async function previewRestore(env: RestoreEnv, file: string, passphrase: string | undefined, decisions: RestoreDecisions = {}): Promise<RestorePreview> {
  const head = await inspectHeader(file); // throws NOT_A_BACKUP / UNSUPPORTED_VERSION without a passphrase
  const reader = await openBackup(file, { passphrase });
  const client = pgClient(env);
  await client.connect();
  try {
    const m = await reader.manifest();
    const findings: Finding[] = [...checkCompatibility(m)];
    const dest = await inspectDestination(qOf(client), env.uploadsRoot);
    findings.push(...dest.blocks);
    // the users of the backup (small, early in the file): the mapping against the setup owner is shown, never guessed
    let users: UserPlan[] = [];
    const wanted = new Set(['data/users.ndjson']);
    const got = new Map<string, Buffer>();
    for await (const e of reader.entries()) {
      if (wanted.has(e.name)) { got.set(e.name, await e.buffer()); }
      if (got.size === wanted.size) break;
    }
    if (dest.facts && got.has('data/users.ndjson')) {
      const rows = got.get('data/users.ndjson')!.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      users = planUsers(dest.facts.users, rows.map((r) => ({ id: String(r.id), username: String(r.username), name: String(r.name ?? ''), role: r.role ?? null })), new Set(), dest.facts.owner.username);
    }
    const collisions = users.filter((u) => u.collidesWith);
    const required: string[] = [];
    if (collisions.length) {
      required.push('acknowledgeUserCollisions');
      findings.push({ severity: decisions.acknowledgeUserCollisions ? 'info' : 'block', code: 'USER_NAME_COLLISION', message: `${collisions.length} restored historical user(s) share a user name with an account of this shop: ${collisions.map((c) => `"${c.username}" will be stored as "${c.willBecome}"`).join('; ')}. Restored users are history only and cannot sign in. Confirm this renaming; nothing is guessed.`, count: collisions.length });
    }
    let current: Record<string, string | number> = {};
    if (dest.facts?.hasBusinessData) {
      required.push('acknowledgeReplace');
      const f = dest.facts;
      findings.push({
        severity: decisions.acknowledgeReplace ? 'info' : 'block', code: 'REPLACE_NOT_CONFIRMED',
        message: `This shop already holds business data (${f.replaceRows.filter((r) => !['accounts', 'shop_branches', 'shop_warehouses', 'shop_settings', 'pos_settings', 'pos_receipt_settings', 'users', 'tenants'].includes(r.table)).slice(0, 6).map((r) => `${r.table.replace(/_/g, ' ')}: ${r.count.toLocaleString()}`).join(', ')}). The backup REPLACES it: nothing is merged. A safety backup of the current shop is made first. Confirm to continue.`,
      });
      current = await currentContents(qOf(client), f, f.users.map((u) => u.id));
    }
    for (const a of m.anomalies) findings.push({ severity: 'info', code: `SOURCE_${a.code}`, message: `${a.description}: ${a.count}`, count: a.count });
    const blocks = findings.filter((f) => f.severity === 'block');
    return {
      file: { encrypted: head.encrypted, bytes: head.sizeBytes, formatVersion: head.formatVersion },
      verified: false,
      backup: { shop: m.source.shop, createdAt: m.createdAt, contentHash: m.contentHash, kind: m.kind, source: m.source, timestampPolicy: m.timestampPolicy, adapter: m.adapter, snapshot: m.snapshot, tables: m.tables.length, rows: m.tables.reduce((a, t) => a + t.rows, 0) },
      destination: dest.facts
        ? { shop: dest.facts.tenantName, owner: dest.facts.owner.username, schemaLevel: dest.facts.schemaLevel, storageZone: dest.facts.storageZone, businessZone: dest.facts.businessZone, seedOnly: dest.seedOnly,
            hasBusinessData: dest.facts.hasBusinessData, replaces: dest.facts.replaceRows, uploadFiles: dest.facts.uploadFiles, previousRestores: dest.facts.previousRestores, localUsers: dest.facts.users.length }
        : { shop: '', owner: '', schemaLevel: 0, storageZone: '', businessZone: '', seedOnly: false, hasBusinessData: false, replaces: [], uploadFiles: 0, previousRestores: 0, localUsers: 0 },
      contents: previewContents(m), current,
      files: m.files, exclusions: m.exclusions, transformations: m.transformations, anomalies: m.anomalies, adapterProofs: m.adapterProofs ?? [],
      users,
      timezone: {
        sourceStorageZone: m.timestampPolicy.storageZone, sourceBusinessZone: m.timestampPolicy.businessZone, destinationStorageZoneBefore: dest.facts?.storageZone ?? '',
        destinationWillDeclare: m.timestampPolicy.storageZone,
        rule: 'Stored times are copied exactly as the source holds them. This database will declare the source\'s storage zone and the shop keeps its business zone; the Windows time zone of this PC is never used to read history.',
      },
      findings, requiredAcknowledgements: required,
      canRestore: blocks.length === 0,
    };
  } finally {
    await reader.close();
    await client.end().catch(() => undefined);
  }
}

// ---- Staging ---------------------------------------------------------------------------------------------------------------------------------

export interface StageCheck { key: string; label: string; ok: boolean; detail?: string }

export interface StageReport {
  ok: boolean;
  checks: StageCheck[];
  controlsCompared: number;
  /** Differences the declared transformations are EXPECTED to cause (each with both values). */
  expectedDifferences: ControlDifference[];
  /** Anything else: must be empty. */
  differences: ControlDifference[];
  rowsLoaded: number;
  filesVerified: number;
}

export interface StagedRestore {
  id: string;
  schema: string;
  workDir: string;
  filesDir: string;
  manifest: Manifest;
  manifestSha256: string;
  sourceControls: ControlsDocument;
  filesIndex: FileRecord[];
  destination: DestinationFacts;
  userPlan: UserPlan[];
  /** logical source path -> the local path the restore gives the file */
  localPaths: Map<string, { path: string; entry: string; sha256: string }>;
  report: StageReport;
  decisions: RestoreDecisions;
}

/** What the declared transformations change in the controls (the restore must reproduce exactly this, and nothing else). */
export function stageExpectations(source: ControlResult[]): Partial<Record<string, string>> {
  const exp: Partial<Record<string, string>> = {};
  if (source.find((c) => c.key === 'inventory.reserved')) exp['inventory.reserved'] = '0';
  if (source.find((c) => c.key === 'reserved.rows')) exp['reserved.rows'] = '0';
  return exp;
}

const localPathOf = (logicalPath: string, sha256: string, ext: string): string => {
  const dir = logicalPath.split('/')[2];
  return `/uploads/${dir}/fb-${sha256.slice(0, 20)}.${ext}`;
};

export async function stageRestore(env: RestoreEnv, file: string, passphrase: string | undefined, decisions: RestoreDecisions = {}): Promise<StagedRestore> {
  const log = env.log ?? (() => undefined);
  const id = crypto.randomUUID();
  const schema = `restore_stage_${id.slice(0, 8)}`;
  const workDir = path.join(env.dataRoot, 'restore', id);
  const filesDir = path.join(workDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  const client = pgClient(env);
  await client.connect();
  const q = qOf(client);
  let created = false;
  try {
    const reader: BackupReader = await openBackup(file, { passphrase });
    const m = await reader.manifest();
    const findings = [...checkCompatibility(m)];
    const dest = await inspectDestination(q, env.uploadsRoot);
    findings.push(...dest.blocks);
    if (findings.some((f) => f.severity === 'block') || !dest.facts) {
      await reader.close();
      throw new RestoreBlocked('NOT_RESTORABLE', 'This backup cannot be restored here.', findings);
    }
    const facts = dest.facts;
    if (facts.hasBusinessData && !decisions.acknowledgeReplace) {
      await reader.close();
      throw new RestoreBlocked('ACKNOWLEDGEMENT_REQUIRED', 'This shop already holds business data. Confirm that the backup REPLACES it before anything is loaded.', [
        { severity: 'block', code: 'REPLACE_NOT_CONFIRMED', message: 'The backup replaces the current business data of this shop (nothing is merged). Confirm it to continue.' },
      ]);
    }
    const entryHash = new Map(m.entries.map((e) => [e.name, e.sha256]));

    // ---- stage tables ----------------------------------------------------------------------------------------------------------------------
    await client.query(`CREATE SCHEMA ${ident(schema)}`);
    created = true;
    for (const t of restorableTables()) await client.query(`CREATE TABLE ${ident(schema)}.${ident(t)} (LIKE public.${ident(t)} INCLUDING DEFAULTS)`);
    const loaded: Record<string, number> = {};
    const tableInfo = new Map(m.tables.map((t) => [`data/${t.name}.ndjson`, t]));
    let controlsDoc: ControlsDocument | null = null;
    let filesIndexBuf: Buffer | null = null;
    let rowsLoaded = 0;
    let filesVerified = 0;

    for await (const e of reader.entries()) {
      const want = entryHash.get(e.name)!;
      const hash = crypto.createHash('sha256');
      const t = tableInfo.get(e.name);
      if (t) {
        const colTypes = (await q(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`, [`${ident(schema)}.${ident(t.name)}`]))
          .reduce((acc: Record<string, string>, r: any) => { acc[r.name] = r.type; return acc; }, {});
        const cols = t.columns;
        const colList = cols.map(ident).join(', ');
        const defs = cols.map((c) => `${ident(c)} ${colTypes[c]}`).join(', ');
        const insert = `INSERT INTO ${ident(schema)}.${ident(t.name)} (${colList}) SELECT ${colList} FROM jsonb_to_recordset($1::jsonb) AS x(${defs})`;
        let batch: string[] = [];
        let bytes = 0;
        let count = 0;
        let rest = '';
        const flush = async () => {
          if (!batch.length) return;
          await client.query(insert, [`[${batch.join(',')}]`]);
          count += batch.length;
          batch = []; bytes = 0;
        };
        for await (const piece of e.chunks()) {
          hash.update(piece);
          rest += piece.toString('utf8');
          let nl: number;
          while ((nl = rest.indexOf('\n')) >= 0) {
            const line = rest.slice(0, nl);
            rest = rest.slice(nl + 1);
            if (!line) continue;
            batch.push(line); bytes += line.length;
            if (batch.length >= 1000 || bytes > 4_000_000) await flush();
          }
        }
        if (rest.trim()) batch.push(rest.trim());
        await flush();
        if (hash.digest('hex') !== want) throw new BackupError('DAMAGED', 'entry hash', { entry: e.name });
        if (count !== t.rows) throw new BackupError('DAMAGED', 'row count', { entry: e.name, loaded: count, expected: t.rows });
        loaded[t.name] = count;
        rowsLoaded += count;
        log(`  staged ${t.name}: ${count} rows`);
      } else if (e.name.startsWith('files/')) {
        const dst = path.join(filesDir, path.basename(e.name));
        const fh = await fs.promises.open(dst, 'w');
        try {
          for await (const piece of e.chunks()) { hash.update(piece); await fh.write(piece); }
        } finally { await fh.close(); }
        if (hash.digest('hex') !== want) throw new BackupError('DAMAGED', 'file hash', { entry: e.name });
        filesVerified += 1;
      } else {
        const buf = await e.buffer();
        if (crypto.createHash('sha256').update(buf).digest('hex') !== want) throw new BackupError('DAMAGED', 'entry hash', { entry: e.name });
        if (e.name === 'controls.json') controlsDoc = JSON.parse(buf.toString('utf8'));
        else if (e.name === 'files.ndjson') filesIndexBuf = buf;
      }
    }
    await reader.close();
    for (const t of m.tables) if (loaded[t.name] === undefined) throw new BackupError('DAMAGED', 'table missing', { entry: t.entry });
    if (!controlsDoc) throw new BackupError('DAMAGED', 'controls missing', { entry: 'controls.json' });
    const filesIndex: FileRecord[] = filesIndexBuf ? (filesIndexBuf as Buffer).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

    // ---- users: the mapping against the setup owner is explicit, never guessed ---------------------------------------------------------------
    const stagedUsers = await q(`SELECT id, username, name, role FROM ${ident(schema)}."users" ORDER BY id`);
    const userPlan = planUsers(facts.users, stagedUsers.map((r: any) => ({ id: r.id, username: r.username, name: r.name ?? '', role: r.role })), new Set(), facts.owner.username);
    const collisions = userPlan.filter((u) => u.collidesWith);
    if (collisions.length && !decisions.acknowledgeUserCollisions) {
      throw new RestoreBlocked('ACKNOWLEDGEMENT_REQUIRED', 'Please confirm how restored users that share a user name with the shop owner are stored.', [
        { severity: 'block', code: 'USER_NAME_COLLISION', message: collisions.map((c) => `"${c.username}" -> "${c.willBecome}"`).join('; '), count: collisions.length },
      ]);
    }

    // ---- isolation BEFORE the remap: every row must carry the tenant the backup says it is from (a stray row would otherwise be remapped silently) ----
    const S = ident(schema);
    const sourceTenant = m.source.shop.id;
    let strays = 0;
    const strayTables: string[] = [];
    for (const t of restorableTables()) {
      if (!tableGraph(t).columns.some((c) => c.name === 'tenant_id')) continue;
      const n = Number((await q(`SELECT COUNT(*)::int AS n FROM ${S}.${ident(t)} WHERE tenant_id <> $1`, [sourceTenant]))[0].n);
      if (n) { strays += n; strayTables.push(`${t}: ${n}`); }
    }
    const rootId = (await q(`SELECT id FROM ${S}."tenants"`)).map((r: any) => r.id);
    if (strays || rootId.length !== 1 || rootId[0] !== sourceTenant) {
      throw new RestoreBlocked('ISOLATION_VIOLATION', 'The backup contains rows that do not belong to the shop it says it is from. Nothing was restored.', [{ severity: 'block', code: 'ISOLATION_VIOLATION', message: strays ? `rows of another tenant: ${strayTables.join('; ')}` : 'the shop row does not match the shop named in the backup' }]);
    }

    // ---- transformations (declared in the manifest; the file itself stays verbatim) -----------------------------------------------------------
    const dest_id = facts.tenantId;
    for (const t of restorableTables()) {
      if (tableGraph(t).columns.some((c) => c.name === 'tenant_id')) await client.query(`UPDATE ${S}.${ident(t)} SET tenant_id = $1`, [dest_id]);
    }
    await client.query(`UPDATE ${S}."tenants" SET id = $1`, [dest_id]);
    // authentication reset: historical identities only
    const g = (t: string, c: string) => tableGraph(t).columns.some((x) => x.name === c);
    const userSets = ['password = NULL', 'is_active = FALSE', 'restored_historical = TRUE', ...(g('users', 'pin_hash') ? ['pin_hash = NULL'] : []), ...(g('users', 'pin_failed_count') ? ['pin_failed_count = 0'] : []), ...(g('users', 'pin_locked') ? ['pin_locked = FALSE'] : []), ...(g('users', 'login_status') ? ['login_status = DEFAULT'] : [])];
    await client.query(`UPDATE ${S}."users" SET ${userSets.join(', ')}`);
    for (const u of userPlan.filter((x) => x.collidesWith)) await client.query(`UPDATE ${S}."users" SET username = $2 WHERE id = $1`, [u.sourceUserId, u.willBecome]);
    // stale reservations (decision U1) and the historical markers (U4)
    await client.query(`UPDATE ${S}."shop_inventory" SET quantity_reserved = 0`);
    await client.query(`UPDATE ${S}."cashier_shifts" SET restored_historical = TRUE`);
    const termSets = ['restored_historical = TRUE', 'device_id = NULL', 'last_ip = NULL', 'last_seen_at = NULL', 'app_version = NULL', 'revoked_at = NULL', 'last_sync = NULL'];
    await client.query(`UPDATE ${S}."shop_terminals" SET ${termSets.join(', ')}`);
    await client.query(`UPDATE ${S}."shop_terminals" t SET code = t.code || '~cloud' WHERE lower(t.code) IN (SELECT lower(code) FROM public.shop_terminals WHERE tenant_id = $1 AND NOT restored_historical)`, [dest_id]);
    await client.query(`UPDATE ${S}."recurring_expenses" SET auto_generate = FALSE`);

    // ---- files: local paths for the references that have a verified file; the rest become empty and are reported ------------------------------
    const localPaths = new Map<string, { path: string; entry: string; sha256: string }>();
    const byTableCol = new Map<string, { id: string[]; val: (string | null)[] }>();
    for (const rec of filesIndex) {
      if (rec.status === 'included' && rec.sha256 && rec.ext && rec.entry) localPaths.set(rec.logicalPath, { path: localPathOf(rec.logicalPath, rec.sha256, rec.ext), entry: rec.entry, sha256: rec.sha256 });
      for (const o of rec.owners) {
        const key = `${o.table}.${o.column}`;
        const slot = byTableCol.get(key) ?? byTableCol.set(key, { id: [], val: [] }).get(key)!;
        slot.id.push(o.rowId);
        slot.val.push(rec.status === 'included' && rec.sha256 && rec.ext ? localPathOf(rec.logicalPath, rec.sha256, rec.ext) : null);
      }
    }
    for (const [key, slot] of byTableCol) {
      const [table, column] = key.split('.');
      if (table === 'tenants') {
        await client.query(`UPDATE ${S}.${ident(table)} SET ${ident(column)} = $1`, [slot.val[0]]);
        continue;
      }
      await client.query(`UPDATE ${S}.${ident(table)} t SET ${ident(column)} = m.v FROM (SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS v) m WHERE t.id = m.id`, [slot.id, slot.val]);
    }
    // any other reference to an upload path that is not in the index (it was not carried) must not survive as a source address
    for (const f of [{ t: 'shop_products', c: 'image_url' }, { t: 'categories', c: 'mobile_icon_url' }, { t: 'shop_brands', c: 'logo_url' }, { t: 'expenses', c: 'attachment_url' }]) {
      await client.query(`UPDATE ${S}.${ident(f.t)} SET ${ident(f.c)} = NULL WHERE ${ident(f.c)} IS NOT NULL AND ${ident(f.c)} NOT LIKE '/uploads/%/fb-%'`);
    }

    // ---- validation -----------------------------------------------------------------------------------------------------------------------------
    const checks: StageCheck[] = [];
    const add = (key: string, label: string, ok: boolean, detail?: string) => checks.push({ key, label, ok, ...(detail ? { detail } : {}) });
    add('hashes', 'Every table and file entry matches its recorded SHA-256; the end record and content hash agree', true, `${rowsLoaded} rows, ${filesVerified} files`);
    // tenant uniformity
    let foreign = 0;
    for (const t of restorableTables()) if (g(t, 'tenant_id')) foreign += Number((await q(`SELECT COUNT(*)::int AS n FROM ${S}.${ident(t)} WHERE tenant_id <> $1`, [dest_id]))[0].n);
    add('isolation.tenant', 'Every staged row belongs to the destination shop (no row of another tenant)', foreign === 0, foreign ? `${foreign} row(s)` : undefined);
    // relationships
    const stubs = stubEdges();
    let broken = 0;
    const brokenDetail: string[] = [];
    for (const t of restorableTables()) {
      for (const p of tableGraph(t).parents) {
        if (!isRestorable(p.table)) {
          const n = Number((await q(`SELECT COUNT(*)::int AS n FROM ${S}.${ident(t)} WHERE ${ident(p.col)} IS NOT NULL`))[0].n);
          if (n && stubs.some((s) => s.table === t && s.column === p.col)) { broken += n; brokenDetail.push(`${t}.${p.col}->${p.table}: ${n}`); }
          continue;
        }
        const n = Number((await q(`SELECT COUNT(*)::int AS n FROM ${S}.${ident(t)} c WHERE c.${ident(p.col)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${S}.${ident(p.table)} x WHERE x.${ident(p.refCol)} = c.${ident(p.col)})`))[0].n);
        if (n) { broken += n; brokenDetail.push(`${t}.${p.col}->${p.table}: ${n}`); }
      }
    }
    add('relationships.fk', 'Every foreign key of every staged row resolves to a staged row', broken === 0, brokenDetail.slice(0, 8).join('; ') || undefined);
    // soft references: the unresolved ones must be exactly the ones the snapshot recorded (documented source anomalies), nothing more
    const recorded = new Map<string, number>();
    for (const a of m.anomalies) if ((a.code === 'DANGLING_SOFT_REFERENCE' || a.code === 'REFERENCE_TO_EXCLUDED_RECORD') && (a.detail as any)?.column) recorded.set((a.detail as any).column, (recorded.get((a.detail as any).column) ?? 0) + a.count);
    const softProblems: string[] = [];
    for (const s of softReferences()) {
      if (s.targets === 'opaque') continue;
      const union = s.targets.filter((t) => isRestorable(t)).map((t) => `SELECT id FROM ${S}.${ident(t)}`).join(' UNION ALL ');
      const n = Number((await q(`SELECT COUNT(DISTINCT c.${ident(s.column)})::int AS n FROM ${S}.${ident(s.table)} c WHERE c.${ident(s.column)} IS NOT NULL AND c.${ident(s.column)} <> '' ${union ? `AND c.${ident(s.column)} NOT IN (${union})` : ''}`))[0].n);
      const want = recorded.get(`${s.table}.${s.column}`) ?? 0;
      if (n !== want) softProblems.push(`${s.table}.${s.column}: ${n} unresolved, snapshot recorded ${want}`);
    }
    add('relationships.soft', 'Soft and polymorphic references: the unresolved ones are exactly the documented source anomalies', softProblems.length === 0, softProblems.slice(0, 8).join('; ') || undefined);
    // files
    const missingLocal = filesIndex.filter((r) => r.status === 'included' && !fs.existsSync(path.join(filesDir, path.basename(r.entry!))));
    add('files', 'Every file the references need is staged and verified', missingLocal.length === 0, missingLocal.length ? `${missingLocal.length} missing` : `${localPaths.size} files`);
    // controls
    const stageClient = pgClient(env);
    await stageClient.connect();
    let staged: ControlResult[] = [];
    try {
      await stageClient.query(`SET search_path TO ${S}, public`);
      staged = await runControls(qOf(stageClient), { tenantId: dest_id, storageZone: m.timestampPolicy.storageZone, businessZone: m.timestampPolicy.businessZone, ignoreUsers: [] });
    } finally { await stageClient.end().catch(() => undefined); }
    const { differences, expectedDifferences, compared } = compareControls(controlsDoc.controls, staged, stageExpectations(controlsDoc.controls));
    add('controls', 'Every control total of the snapshot, recomputed on the staged data, matches (the declared transformations excepted)', differences.length === 0, differences.length ? differences.slice(0, 5).map((d) => `${d.key}: source ${d.source}, staged ${d.destination}`).join('; ') : `${compared} controls`);
    const ok = checks.every((c) => c.ok);
    const report: StageReport = { ok, checks, controlsCompared: compared, expectedDifferences, differences, rowsLoaded, filesVerified };
    fs.writeFileSync(path.join(workDir, 'STAGE.json'), JSON.stringify({ id, schema, report, manifestSha256: reader.manifestSha256 }, null, 1));
    if (!ok) throw new RestoreBlocked('STAGING_VALIDATION_FAILED', 'The staged copy did not pass validation; the shop was not changed.', checks.filter((c) => !c.ok).map((c) => ({ severity: 'block' as const, code: c.key.toUpperCase(), message: `${c.label}: ${c.detail ?? 'failed'}` })));
    return { id, schema, workDir, filesDir, manifest: m, manifestSha256: reader.manifestSha256!, sourceControls: controlsDoc, filesIndex, destination: facts, userPlan, localPaths, report, decisions };
  } catch (e) {
    if (created) await client.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`).catch(() => undefined);
    fs.rmSync(workDir, { recursive: true, force: true });
    throw e;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Remove a staging (schema and work directory), e.g. after a failed or cancelled run. */
export async function discardStaging(env: RestoreEnv, staged: Pick<StagedRestore, 'schema' | 'workDir'>): Promise<void> {
  const c = pgClient(env);
  await c.connect();
  try { await c.query(`DROP SCHEMA IF EXISTS ${ident(staged.schema)} CASCADE`); } finally { await c.end(); }
  fs.rmSync(staged.workDir, { recursive: true, force: true });
}
