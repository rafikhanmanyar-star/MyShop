import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { installTimestampParser, localDaySql, parseWallClock, setStorageTimezone, storageWallClock, wallClock } from './storageTime.js';

describe('storage-zone time helpers', () => {
  afterEach(() => setStorageTimezone(null));

  it('reads wall clock in a zone, at the 19:00 and midnight boundaries of Asia/Karachi (UTC+5)', () => {
    expect(parseWallClock('2026-09-26 18:59:59', 'Asia/Karachi').toISOString()).toBe('2026-09-26T13:59:59.000Z');
    expect(parseWallClock('2026-09-26 19:00:00', 'Asia/Karachi').toISOString()).toBe('2026-09-26T14:00:00.000Z');
    expect(parseWallClock('2026-09-26 23:59:59.5', 'Asia/Karachi').toISOString()).toBe('2026-09-26T18:59:59.500Z');
    expect(parseWallClock('2026-09-27 00:00:00.123956', 'Asia/Karachi').toISOString()).toBe('2026-09-26T19:00:00.123Z'); // truncated, as node-pg does
    expect(parseWallClock('2026-09-27 00:00:00', 'UTC').toISOString()).toBe('2026-09-27T00:00:00.000Z');
  });

  it('writes an instant as wall clock in the storage zone (PostgreSQL) or UTC (SQLite)', () => {
    setStorageTimezone('Asia/Karachi');
    expect(storageWallClock('2026-09-26T19:00:00.000Z')).toBe('2026-09-27 00:00:00.000');
    expect(storageWallClock('2026-09-26T19:00:00.000Z', 'sqlite')).toBe('2026-09-26 19:00:00.000');
    setStorageTimezone('UTC');
    expect(storageWallClock('2026-09-26T19:00:00.000Z')).toBe('2026-09-26 19:00:00.000');
    expect(wallClock(new Date('2026-09-26T19:00:00.000Z'), 'Asia/Karachi')).toBe('2026-09-27 00:00:00.000');
  });

  it('normalises the recorded zone names PostgreSQL reports; an unknown one is ignored', () => {
    setStorageTimezone('Etc/UTC');
    expect(storageWallClock('2026-09-26T19:00:00.000Z')).toBe('2026-09-26 19:00:00.000');
    setStorageTimezone('Not/AZone');
    expect(storageWallClock('2026-09-26T19:00:00.000Z')).toBe('2026-09-26 19:00:00.000'); // unknown → UTC until known
  });

  it('the timestamp parser reads the storage zone, not the Node process zone', () => {
    installTimestampParser();
    const parse = pg.types.getTypeParser(1114 as any) as (s: string) => Date;
    setStorageTimezone('UTC');
    expect(parse('2026-09-26 19:30:00').toISOString()).toBe('2026-09-26T19:30:00.000Z');
    setStorageTimezone('Asia/Karachi');
    expect(parse('2026-09-26 19:30:00').toISOString()).toBe('2026-09-26T14:30:00.000Z');
  });

  it('builds a shop-local day expression through the storage zone', () => {
    setStorageTimezone('UTC');
    expect(localDaySql('s.created_at', 'Asia/Karachi')).toBe("TO_CHAR((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD')");
    expect(localDaySql('r.return_date', 'Asia/Karachi', 'timestamptz')).toBe("TO_CHAR((r.return_date) AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD')");
  });
});
