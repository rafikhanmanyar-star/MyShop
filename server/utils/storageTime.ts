/**
 * How `timestamp without time zone` values are interpreted (WP-17b, shop-local dates).
 *
 * Such a column holds the wall clock of the database session that wrote it: `NOW()` and the column defaults
 * write the session's `TimeZone`. Cloud (Render) sessions are UTC, so Cloud rows hold UTC wall clock. A desktop
 * PostgreSQL created by `initdb` on a Pakistan PC defaults to Asia/Karachi, so its rows hold Karachi wall clock.
 * Existing rows are never rewritten. Instead each database records the zone it stores in (migration 093,
 * `db_conventions.timestamp_storage_timezone`, taken from the server default the first time the migration runs),
 * and every reader interprets the column through that zone:
 *   - every app session is pinned to it (databaseService), so `NOW()` keeps writing the same convention and
 *     `col::timestamptz` / `col >= $n::timestamptz` convert with it;
 *   - values read into Node are parsed in it (not in the Node process's own zone);
 *   - report bounds and buckets are shop-local days, converted to it (`storageWallClock`, `localDaySql`).
 * SQLite stores UTC (`CURRENT_TIMESTAMP`).
 */
import pg from 'pg';
import { normalizeShopTimezone } from './shopTimezone.js';

let storageTz: string | null = null;
/** Where the storage zone came from: the database's recorded convention (migration 093), the session's own zone, or nothing yet. */
export type StorageZoneSource = 'recorded' | 'session' | 'unset';
let storageSource: StorageZoneSource = 'unset';

let nodeZoneKey: string | undefined;
let nodeZoneValue = '';
/**
 * The zone this Node process runs in right now. It can change at run time (the API pins it to the database's storage zone,
 * utils/timezonePolicy.ts), so it is read from the environment key, not captured once at import.
 */
export function currentNodeZone(): string {
  const key = process.env.TZ ?? '';
  if (nodeZoneKey !== key || !nodeZoneValue) {
    nodeZoneKey = key;
    nodeZoneValue = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  return nodeZoneValue;
}

export function isValidZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone this database's `timestamp without time zone` values are stored in; UTC until it is known. */
export function getStorageTimezone(): string {
  return storageTz ?? 'UTC';
}

export function storageTimezoneKnown(): boolean {
  return storageTz != null;
}

export function getStorageZoneSource(): StorageZoneSource {
  return storageTz == null ? 'unset' : storageSource;
}

export function setStorageTimezone(tz: string | null | undefined, source: StorageZoneSource = 'session'): void {
  const t = String(tz ?? '').trim();
  const norm = /^(utc|gmt|etc\/utc|z|zulu|universal|uct)$/i.test(t) ? 'UTC' : t;
  storageTz = norm && isValidZone(norm) ? norm : null;
  storageSource = storageTz ? source : 'unset';
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Wall-clock digits of an instant in a zone: "2026-09-26 19:00:00.000". */
export function wallClock(instant: Date, tz: string): string {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${pad(instant.getUTCMilliseconds(), 3)}`;
}

/**
 * A bound for comparing with a `timestamp without time zone` column in SQL on either engine: the instant's wall
 * clock in the storage zone (PostgreSQL) or in UTC (SQLite). Against a `timestamptz` column PostgreSQL reads it
 * in the session zone, which is pinned to the same storage zone, so it is the same instant there too.
 */
export function storageWallClock(instantIso: string | Date, engine: 'postgres' | 'sqlite' = 'postgres'): string {
  const d = instantIso instanceof Date ? instantIso : new Date(instantIso);
  return wallClock(d, engine === 'sqlite' ? 'UTC' : getStorageTimezone());
}

const zoneLiteral = (tz: string) => `'${tz.replace(/'/g, "''")}'`;

/**
 * SQL for the shop-local calendar day ("YYYY-MM-DD") of a column (PostgreSQL). A `timestamp without time zone`
 * column is first read as an instant in the storage zone; a `timestamptz` column already is one.
 */
export function localDaySql(col: string, shopTz: string, kind: 'timestamp' | 'timestamptz' = 'timestamp'): string {
  const tz = zoneLiteral(normalizeShopTimezone(shopTz));
  const instant = kind === 'timestamp' ? `(${col} AT TIME ZONE ${zoneLiteral(getStorageTimezone())})` : `(${col})`;
  return `TO_CHAR(${instant} AT TIME ZONE ${tz}, 'YYYY-MM-DD')`;
}

/** SQL for the instant a `timestamp without time zone` column holds (PostgreSQL), independent of the session. */
export function instantSql(col: string): string {
  return `(${col} AT TIME ZONE ${zoneLiteral(getStorageTimezone())})`;
}

/** Parse "YYYY-MM-DD HH:MM:SS[.ffffff]" as wall clock in `tz`. */
export function parseWallClock(s: string, tz: string): Date {
  const m = /^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return new Date(s);
  const [, y, mo, d, h, mi, se, frac] = m;
  // Microseconds are truncated to milliseconds, as node-pg does.
  const ms = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
  const guess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se), ms);
  if (tz === 'UTC') return new Date(guess);
  // Offset of the zone at that moment (second pass settles instants near a zone change).
  const offsetAt = (t: number) => {
    const w = wallClock(new Date(t), tz);
    const wm = /^(\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)\.(\d+)$/.exec(w)!;
    return Date.UTC(+wm[1], +wm[2] - 1, +wm[3], +wm[4], +wm[5], +wm[6], +wm[7]) - t;
  };
  const first = guess - offsetAt(guess);
  return new Date(guess - offsetAt(first));
}

/** node-pg's own reading: wall clock in the Node process's zone. */
function parseLocal(s: string): Date | number {
  if (s === 'infinity') return Infinity;
  if (s === '-infinity') return -Infinity;
  const m = /^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return new Date(s);
  const ms = m[7] ? Number(m[7].padEnd(3, '0').slice(0, 3)) : 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms);
  if (Number(m[1]) < 100) d.setFullYear(Number(m[1]));
  return d;
}

/**
 * `timestamp without time zone` → Date, read in the storage zone. When the Node process runs in that same zone
 * (Cloud: UTC/UTC; a desktop: its own zone) this is exactly node-pg's own reading. Before the zone is known
 * (the first queries of a process) node-pg's reading is kept.
 */
export function installTimestampParser(): void {
  pg.types.setTypeParser(1114 as any, (s: string) => {
    const tz = getStorageTimezone();
    if (!storageTimezoneKnown() || tz === currentNodeZone() || s === 'infinity' || s === '-infinity' || / BC$/.test(s)) return parseLocal(s);
    return parseWallClock(s, tz);
  });
}

/** True when Node writes Date parameters in a different zone than the database stores (logged at start-up). */
export function nodeZoneDiffersFromStorage(at = new Date()): boolean {
  if (!storageTimezoneKnown()) return false;
  return wallClock(at, currentNodeZone()) !== wallClock(at, getStorageTimezone());
}
