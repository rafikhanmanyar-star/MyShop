import { afterEach, describe, expect, it } from 'vitest';
import { toApiInstant } from './apiTimestamps.js';
import { setStorageTimezone } from './storageTime.js';

describe('toApiInstant', () => {
  afterEach(() => setStorageTimezone(null));

  it('treats a naive DB string as UTC wall clock on a UTC-storage database (Cloud)', () => {
    setStorageTimezone('UTC');
    expect(toApiInstant('2025-05-22 07:07:00')).toBe('2025-05-22T07:07:00.000Z');
  });

  it('treats a naive DB string as the storage zone wall clock on a desktop database', () => {
    setStorageTimezone('Asia/Karachi');
    expect(toApiInstant('2025-05-22 12:07:00')).toBe('2025-05-22T07:07:00.000Z');
  });

  it('sends a Date as the instant it is (the node-pg parser already reads the storage zone)', () => {
    expect(toApiInstant(new Date('2025-05-22T07:07:00.000Z'))).toBe('2025-05-22T07:07:00.000Z');
  });

  it('passes through ISO with Z', () => {
    expect(toApiInstant('2025-05-22T07:07:00.000Z')).toBe('2025-05-22T07:07:00.000Z');
  });
});
