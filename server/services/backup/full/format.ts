/**
 * `MyShop Full Shop Backup v1` (`.myshopbackup`): the manifest and the rules every entry follows.
 *
 * One edition-neutral product format with two payload kinds:
 *   kind "shop"      tenant-scoped logical backup (the only kind a Cloud shop can produce): data/<table>.ndjson, files/…
 *   kind "database"  Standalone's own whole-database backup: database/dump.pgdump (+ sidecar) and the tenant files
 * Nothing in the format names an edition: a backup made for a Simple shop restores into a Network main PC the same way.
 *
 * The manifest is the first record of the (encrypted) body, so a Preview needs only the first chunk(s). It lists every
 * other entry with its size and SHA-256; `contentHash` is the SHA-256 over those lines. It carries NO secret: no connection
 * string, no environment, no credential, no password hash, no session or token.
 */
import crypto from 'node:crypto';

export const FORMAT = 'myshop-full-backup';
export const FORMAT_VERSION = 1;
export const FILE_EXTENSION = '.myshopbackup';

export type BackupKind = 'shop' | 'database';
export type EntryKind = 'data' | 'schema' | 'file' | 'files-index' | 'controls' | 'database' | 'sidecar' | 'meta';

export interface EntryInfo {
  name: string;
  kind: EntryKind;
  size: number;
  sha256: string;
}

export interface TableInfo {
  name: string;
  /** Phase 1 coverage class. */
  class: 'EXACT' | 'TRANSFORM';
  rows: number;
  /** The columns exactly as exported, in order. */
  columns: string[];
  entry: string;
  sha256: string;
  bytes: number;
}

export interface ExclusionSummary {
  /** Tables not carried at all, with the tenant's row count (the manifest never lists a silent drop). */
  tables: { name: string; class: 'EXCLUDE' | 'RESET' | 'GLOBAL'; rows: number; reason: string }[];
  /** Columns of carried tables that are not exported (secrets, device state). */
  columns: { table: string; column: string; reason: string }[];
  /** Source-only structures (Cloud lineage) that were proven empty or default for this shop. */
  sourceOnly: { kind: 'table' | 'column'; name: string; proof: string }[];
  /** Files belonging to excluded features (counted, never copied). */
  files: { feature: string; count: number; reason: string }[];
}

/** What the RESTORE will do, declared here so the transformation is part of the evidence (the file itself stays verbatim). */
export interface DeclaredTransformation {
  id: string;
  description: string;
  tables: string[];
  rule: string;
  /** The source value the restore report will compare against, when there is one. */
  sourceValue?: string | number | null;
}

export interface SourceAnomaly {
  code: string;
  description: string;
  count: number;
  detail?: Record<string, unknown>;
}

export interface Manifest {
  format: typeof FORMAT;
  version: number;
  /** A reader older than this must refuse the file. */
  minReaderVersion: number;
  kind: BackupKind;
  /** UTC instant of creation, and the zone of the machine that created it (information only, never used to read data). */
  createdAt: string;
  creator: { zone: string; tool: string; toolVersion: string };
  source: {
    edition: 'cloud' | 'simple' | 'network' | 'unknown';
    appVersion: string;
    schema: { lineage: 'cloud' | 'standalone'; migrationLevel: number; migrationCount: number; migrationNamesHash: string };
    /** The zone the source database stores `timestamp without time zone` values in. */
    databaseTimezone: string;
    /** Where that conclusion comes from (recorded convention, database setting, ...). */
    databaseTimezoneEvidence: string;
    /** The shop's own calendar (`tenants.timezone`), normalised, and the raw stored value. */
    businessTimezone: string;
    businessTimezoneRaw: string | null;
    shop: { id: string; name: string; companyName: string | null; slug: string | null };
    serverVersion?: string;
  };
  /** How timestamps are treated on restore; the values in the file are the source's, verbatim. */
  timestampPolicy: { id: 'storage-zone-preserve'; version: 1; storageZone: string; businessZone: string };
  adapter: { id: string; version: number } | null;
  /** The consistent snapshot every table, file list and control was taken from. */
  snapshot: { id: string; takenAt: string; isolation: 'repeatable read'; readOnly: true } | null;
  tables: TableInfo[];
  files: { count: number; bytes: number; references?: number; missing?: number; corrupt?: number; rejected?: number };
  /** What had to be true for each shared column to load into the Standalone schema without changing a single value, and was checked on the shop's rows. */
  adapterProofs?: { kind: 'narrowing' | 'nullability' | 'length'; column: string; source: string; target: string; proof: string }[];
  /** The scalar control totals (the full list, with detail, is the `controls` entry): readable by a Preview without reading the file. */
  controlsSummary?: Record<string, string>;
  exclusions: ExclusionSummary;
  transformations: DeclaredTransformation[];
  anomalies: SourceAnomaly[];
  /** Entry holding the source control totals, and its hash (immutable evidence for this snapshot). */
  controls: { entry: string; sha256: string } | null;
  entries: EntryInfo[];
  contentHash: string;
}

export const ENTRY_NAME_RE = /^[A-Za-z0-9._\-/]+$/;

export function checkEntryName(name: string): void {
  if (!ENTRY_NAME_RE.test(name) || name.length > 240 || name.startsWith('/') || name.endsWith('/') || name.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`invalid entry name: ${name.slice(0, 80)}`);
  }
}

/** SHA-256 over the sorted `name\nsize\nsha256\n` lines of all entries. */
export function contentHashOf(entries: Pick<EntryInfo, 'name' | 'size' | 'sha256'>[]): string {
  const h = crypto.createHash('sha256');
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) h.update(`${e.name}\n${e.size}\n${e.sha256}\n`);
  return h.digest('hex');
}

export const sha256Hex = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

/** Structural check of a manifest read from a file; the container has already authenticated it. */
export function validateManifest(m: any): Manifest {
  const bad = (why: string): never => { throw new Error(`manifest invalid: ${why}`); };
  if (!m || typeof m !== 'object') bad('not an object');
  if (m.format !== FORMAT) bad('format');
  if (!Number.isInteger(m.version) || !Number.isInteger(m.minReaderVersion)) bad('version');
  if (m.kind !== 'shop' && m.kind !== 'database') bad('kind');
  if (!Array.isArray(m.entries)) bad('entries');
  const seen = new Set<string>();
  for (const e of m.entries) {
    if (typeof e?.name !== 'string' || !Number.isInteger(e.size) || e.size < 0 || !/^[0-9a-f]{64}$/.test(e.sha256 ?? '')) bad('entry');
    checkEntryName(e.name);
    if (seen.has(e.name)) bad(`duplicate entry ${e.name}`);
    seen.add(e.name);
  }
  if (contentHashOf(m.entries) !== m.contentHash) bad('contentHash does not match the entries');
  for (const t of m.tables ?? []) if (!seen.has(t.entry)) bad(`table ${t.name} has no entry`);
  if (m.controls && !seen.has(m.controls.entry)) bad('controls entry missing');
  return m as Manifest;
}
