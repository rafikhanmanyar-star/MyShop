import { describe, expect, it } from 'vitest';
import { localYmd } from './localYmd';

describe('localYmd', () => {
  it('keeps a plain date and reads an ISO timestamp in local time (never the UTC day before)', () => {
    expect(localYmd('2026-09-24')).toBe('2026-09-24');
    expect(localYmd(new Date(2026, 8, 24, 0, 0, 0).toISOString())).toBe('2026-09-24');
    expect(localYmd(new Date(2026, 8, 24, 23, 59, 0).toISOString())).toBe('2026-09-24');
    expect(localYmd(null)).toBe('');
  });
});
