import { describe, expect, it, vi } from 'vitest';

vi.mock('../settingsApi', () => ({ settingsApi: { getGeneral: vi.fn() } }));

import { calendarDate } from './dataTransfer';

describe('calendarDate (Excel export dates)', () => {
  it('a Karachi server sends local midnight in UTC; the export keeps the stored day', () => {
    expect(calendarDate('2026-09-24T19:00:00.000Z', 'Asia/Karachi')).toBe('2026-09-25');
  });
  it('a UTC server: the ISO date is the stored day', () => {
    expect(calendarDate('2026-09-25T00:00:00.000Z', 'UTC')).toBe('2026-09-25');
  });
  it('a server west of UTC', () => {
    expect(calendarDate('2026-09-25T05:00:00.000Z', 'America/New_York')).toBe('2026-09-25');
  });
  it('plain dates, empty values and an unknown zone', () => {
    expect(calendarDate('2026-09-25')).toBe('2026-09-25');
    expect(calendarDate(null)).toBe('');
    expect(calendarDate('')).toBe('');
    expect(calendarDate('2026-09-25T00:00:00.000Z', 'Not/AZone')).toBe('2026-09-25');
  });
});
