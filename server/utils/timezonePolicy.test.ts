import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { currentNodeZone, getStorageZoneSource, installTimestampParser, nodeZoneDiffersFromStorage, setStorageTimezone } from './storageTime.js';
import { applyProcessTimezonePolicy, describeTimezonePolicy, pinProcessTimezone, resetPinnedZoneForTests } from './timezonePolicy.js';

const INSTANT = new Date('2026-10-14T16:41:47.711Z'); // a Cloud sale: 16:41:47 UTC = 21:41:47 in Karachi

describe('FB-TZ: the process time zone follows the database, not Windows', () => {
  const originalTz = process.env.TZ;
  const originalPin = process.env.MYSHOP_PIN_PROCESS_TZ;
  const originalEdition = process.env.MYSHOP_EDITION;
  beforeEach(() => {
    resetPinnedZoneForTests();
    process.env.TZ = 'Asia/Karachi'; // "the Windows zone of the shop PC"
    delete process.env.MYSHOP_PIN_PROCESS_TZ;
    process.env.MYSHOP_EDITION = 'simple';
  });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
    if (originalPin === undefined) delete process.env.MYSHOP_PIN_PROCESS_TZ; else process.env.MYSHOP_PIN_PROCESS_TZ = originalPin;
    if (originalEdition === undefined) delete process.env.MYSHOP_EDITION; else process.env.MYSHOP_EDITION = originalEdition;
    setStorageTimezone(null);
    resetPinnedZoneForTests();
  });

  it('pins the process to the storage zone: local-time code then behaves as in Cloud', () => {
    expect(currentNodeZone()).toBe('Asia/Karachi');
    expect(INSTANT.getHours()).toBe(21); // what a PC in Karachi would compute
    const r = pinProcessTimezone('UTC');
    expect(r).toMatchObject({ requested: 'UTC', before: 'Asia/Karachi', after: 'UTC', applied: true, pinned: true });
    expect(currentNodeZone()).toBe('UTC');
    expect(INSTANT.getHours()).toBe(16); // as in Cloud
    expect(INSTANT.getTimezoneOffset()).toBe(0);
    expect(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23' }).format(INSTANT)).toBe('16');
    // idempotent
    expect(pinProcessTimezone('UTC')).toMatchObject({ applied: false, pinned: true });
  });

  it('an invalid zone is refused and nothing changes', () => {
    const r = pinProcessTimezone('Not/AZone');
    expect(r).toMatchObject({ pinned: false, applied: false });
    expect(currentNodeZone()).toBe('Asia/Karachi');
    expect(process.env.TZ).toBe('Asia/Karachi');
  });

  it('the start-up rule: offline editions pin to the recorded zone; Cloud is left alone; the switch works', () => {
    // nothing known yet: nothing to pin to
    expect(applyProcessTimezonePolicy()).toBeNull();
    setStorageTimezone('UTC', 'recorded');
    process.env.MYSHOP_EDITION = 'cloud';
    expect(applyProcessTimezonePolicy()).toBeNull(); // Cloud unchanged
    expect(currentNodeZone()).toBe('Asia/Karachi');
    process.env.MYSHOP_PIN_PROCESS_TZ = '0';
    process.env.MYSHOP_EDITION = 'simple';
    expect(applyProcessTimezonePolicy()).toBeNull(); // switched off
    delete process.env.MYSHOP_PIN_PROCESS_TZ;
    expect(applyProcessTimezonePolicy()).toMatchObject({ pinned: true, applied: true, after: 'UTC' });
    process.env.MYSHOP_EDITION = 'network';
    process.env.TZ = 'America/New_York';
    expect(applyProcessTimezonePolicy()).toMatchObject({ pinned: true, after: 'UTC' });
    // Cloud only when asked
    process.env.MYSHOP_EDITION = 'cloud';
    process.env.TZ = 'Asia/Karachi';
    process.env.MYSHOP_PIN_PROCESS_TZ = '1';
    expect(applyProcessTimezonePolicy()).toMatchObject({ pinned: true, after: 'UTC' });
  });

  it('a native shop (storage zone = its own zone) is unchanged by the rule', () => {
    setStorageTimezone('Asia/Karachi', 'recorded');
    expect(applyProcessTimezonePolicy()).toMatchObject({ pinned: true, applied: false, after: 'Asia/Karachi' });
    expect(INSTANT.getHours()).toBe(21);
  });

  it('describes the policy: storage zone and its source, process zone, whether they match', () => {
    expect(describeTimezonePolicy()).toMatchObject({ storageZone: 'UTC', storageZoneSource: 'unset', processZone: 'Asia/Karachi', processMatchesStorage: false, processZonePinned: false });
    setStorageTimezone('UTC', 'recorded');
    expect(getStorageZoneSource()).toBe('recorded');
    expect(nodeZoneDiffersFromStorage(INSTANT)).toBe(true);
    applyProcessTimezonePolicy();
    expect(describeTimezonePolicy()).toEqual({ storageZone: 'UTC', storageZoneSource: 'recorded', processZone: 'UTC', processZonePinned: true, processMatchesStorage: true });
    expect(nodeZoneDiffersFromStorage(INSTANT)).toBe(false);
    setStorageTimezone('UTC', 'session');
    expect(describeTimezonePolicy().storageZoneSource).toBe('session');
  });

  it('a stored UTC wall clock reads as the same instant whether or not the process was pinned', () => {
    installTimestampParser();
    const parse = pg.types.getTypeParser(1114 as any) as (s: string) => Date;
    setStorageTimezone('UTC', 'recorded');
    const unpinned = parse('2026-10-14 16:41:47.711858'); // process still in Karachi
    pinProcessTimezone('UTC');
    const pinned = parse('2026-10-14 16:41:47.711858');
    expect(unpinned.toISOString()).toBe('2026-10-14T16:41:47.711Z');
    expect(pinned.toISOString()).toBe('2026-10-14T16:41:47.711Z');
  });

  it('declaring the WRONG zone shifts every time by the zone difference (the control that makes the policy testable)', () => {
    installTimestampParser();
    const parse = pg.types.getTypeParser(1114 as any) as (s: string) => Date;
    setStorageTimezone('Asia/Karachi', 'recorded'); // UTC data read as Karachi wall clock
    expect(parse('2026-10-14 16:41:47').toISOString()).toBe('2026-10-14T11:41:47.000Z');
  });
});
