/**
 * Time-zone policy of a MyShop database and of the process that serves it (Full Shop Backup/Restore, FB-TZ).
 *
 * Three zones exist and they are kept apart:
 *   - the STORAGE zone: the wall clock a `timestamp without time zone` column holds. Recorded per database
 *     (`db_conventions.timestamp_storage_timezone`, migration 093). Cloud: UTC. A restored Cloud shop declares UTC.
 *   - the BUSINESS zone: the shop's own calendar (`tenants.timezone`, e.g. Asia/Karachi). Report days, "today" and
 *     date-only values are shop-local days in this zone (utils/shopTimezone.ts). It is data, never the PC's zone.
 *   - the PROCESS zone: what this Node process believes `new Date()`, `getHours()`, `toLocaleString()` mean. It is
 *     NOT allowed to come from the Windows settings: on the offline editions the API pins it to the storage zone, so
 *     every piece of local-time code behaves exactly as it does in Cloud (storage UTC, process UTC), and a PC whose
 *     Windows zone is changed, or travels, cannot shift a single stored or displayed historical time.
 *
 * Nothing here rewrites a stored value. `declareStorageTimezone` and `rebaseTimestampColumns` are the restore-side
 * tools: the first records the zone a restored database stores in, the second re-expresses the few rows an empty
 * destination already holds (written in the PC's zone) in that zone, so that every column of the database follows one
 * convention.
 */
import { readEdition } from '../config/edition.js';
import {
  currentNodeZone, getStorageTimezone, getStorageZoneSource, isValidZone, storageTimezoneKnown, type StorageZoneSource,
} from './storageTime.js';

export interface TimezonePolicy {
  storageZone: string;
  storageZoneSource: StorageZoneSource;
  processZone: string;
  /** The process zone was set by this policy (not inherited from the operating system). */
  processZonePinned: boolean;
  /** Process zone and storage zone are the same zone name. */
  processMatchesStorage: boolean;
}

export interface PinResult {
  requested: string;
  before: string;
  after: string;
  /** The process zone was changed by this call. */
  applied: boolean;
  /** The process now runs in the requested zone. */
  pinned: boolean;
  reason?: string;
}

let pinnedZone: string | null = null;

/** Run the process in `zone` (default: the database's storage zone). Safe to call repeatedly. */
export function pinProcessTimezone(zone: string = getStorageTimezone()): PinResult {
  const before = currentNodeZone();
  if (!isValidZone(zone)) return { requested: zone, before, after: before, applied: false, pinned: false, reason: `"${zone}" is not a valid time zone` };
  let applied = false;
  if (process.env.TZ !== zone || before !== zone) {
    process.env.TZ = zone;
    applied = before !== zone;
  }
  const after = currentNodeZone();
  const pinned = after === zone;
  pinnedZone = pinned ? zone : null;
  return { requested: zone, before, after, applied, pinned, reason: pinned ? undefined : `the process kept running in ${after}` };
}

/**
 * The start-up rule. Offline editions (Simple, Network) always run in their database's recorded storage zone. Cloud is
 * left exactly as it is (its process already runs in UTC) unless `MYSHOP_PIN_PROCESS_TZ=1` asks for it;
 * `MYSHOP_PIN_PROCESS_TZ=0` switches the rule off (tests, diagnosis).
 */
export function applyProcessTimezonePolicy(env: NodeJS.ProcessEnv = process.env): PinResult | null {
  const flag = env.MYSHOP_PIN_PROCESS_TZ;
  if (flag === '0') return null;
  if (readEdition(env) === 'cloud' && flag !== '1') return null;
  if (!storageTimezoneKnown()) return null;
  return pinProcessTimezone();
}

export function describeTimezonePolicy(): TimezonePolicy {
  const storageZone = getStorageTimezone();
  const processZone = currentNodeZone();
  return {
    storageZone,
    storageZoneSource: getStorageZoneSource(),
    processZone,
    processZonePinned: pinnedZone != null && pinnedZone === processZone,
    processMatchesStorage: processZone === storageZone,
  };
}

/** Test hook: forget that this process pinned its zone. */
export function resetPinnedZoneForTests(): void {
  pinnedZone = null;
}

type Q = { query: (sql: string, params?: any[]) => Promise<any> };

const ident = (n: string) => `"${n.replace(/"/g, '""')}"`;

/**
 * Record the zone this database stores its `timestamp without time zone` values in. Written inside the caller's
 * transaction. The session of every later connection is pinned to it (databaseService) and every reader interprets
 * the columns through it.
 */
export async function declareStorageTimezone(client: Q, zone: string): Promise<{ before: string | null; after: string }> {
  if (!isValidZone(zone)) throw new Error(`"${zone}" is not a valid time zone`);
  const before = (await client.query(`SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`))[0]?.value ?? null;
  await client.query(
    `INSERT INTO db_conventions (name, value) VALUES ('timestamp_storage_timezone', $1)
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, recorded_at = NOW()`,
    [zone]
  );
  return { before, after: zone };
}

export interface RebaseResult {
  columns: number;
  rows: number;
  detail: { table: string; column: string; rows: number }[];
}

/**
 * Re-express every `timestamp without time zone` value of the tables that are NOT being replaced (an empty
 * destination holds only a few rows from setup) from `fromZone` wall clock to `toZone` wall clock: the instant stays
 * the same, only the digits change. Tables in `skipTables` are untouched (their rows are replaced anyway).
 */
export async function rebaseTimestampColumns(client: Q, fromZone: string, toZone: string, opts: { skipTables?: Iterable<string>; onlyTables?: Iterable<string> } = {}): Promise<RebaseResult> {
  if (!isValidZone(fromZone) || !isValidZone(toZone)) throw new Error('rebase needs two valid time zones');
  const skip = new Set(opts.skipTables ?? []);
  const only = opts.onlyTables ? new Set(opts.onlyTables) : null;
  const cols: { table_name: string; column_name: string }[] = await client.query(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.data_type = 'timestamp without time zone' ORDER BY 1, 2`
  );
  const detail: RebaseResult['detail'] = [];
  let rows = 0;
  if (fromZone === toZone) return { columns: 0, rows: 0, detail };
  for (const c of cols) {
    if (skip.has(c.table_name) || (only && !only.has(c.table_name))) continue;
    const t = ident(c.table_name);
    const col = ident(c.column_name);
    const r = await client.query(
      `WITH u AS (UPDATE ${t} SET ${col} = (${col} AT TIME ZONE $1) AT TIME ZONE $2 WHERE ${col} IS NOT NULL AND ${col} > '-infinity' AND ${col} < 'infinity' RETURNING 1) SELECT COUNT(*)::int AS n FROM u`,
      [fromZone, toZone]
    );
    const n = Number(r[0]?.n ?? 0);
    if (n) { detail.push({ table: c.table_name, column: c.column_name, rows: n }); rows += n; }
  }
  return { columns: detail.length, rows, detail };
}
