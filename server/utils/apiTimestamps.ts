/**
 * Serialize DB timestamps for API clients.
 * TIMESTAMP WITHOUT TIME ZONE columns hold wall clock in the database's storage zone (utils/storageTime.ts:
 * UTC in Cloud; a desktop PostgreSQL's own zone). node-pg Date values are already read in that zone, so they are
 * sent as they are; a zone-less string is read in the storage zone as well.
 */
import { getStorageTimezone, parseWallClock } from './storageTime.js';

export function toApiInstant(value: unknown): string {
  if (value == null || value === '') {
    return new Date(0).toISOString();
  }

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : new Date(0).toISOString();
  }

  const s = String(value).trim();
  if (!s) return new Date(0).toISOString();

  if (/[zZ]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
  }

  const d = parseWallClock(s.replace('T', ' '), getStorageTimezone());
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
}
