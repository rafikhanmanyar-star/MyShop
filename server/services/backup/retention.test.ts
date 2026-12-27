import { describe, expect, it } from 'vitest';
import { planRetention, type RetentionItem } from './retention';

const NOW = new Date('2026-09-28T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const item = (name: string, kind: RetentionItem['kind'], age: number, verified = true, failed = false): RetentionItem => ({ filename: name, kind, createdAt: daysAgo(age), verified, failed });

describe('backup retention (WP-12)', () => {
  it('keeps the newest 30 auto and 10 manual, deletes the older ones oldest first', () => {
    const items = [...Array.from({ length: 35 }, (_, i) => item(`a${i}`, 'auto', i)), ...Array.from({ length: 12 }, (_, i) => item(`m${i}`, 'manual', i + 0.5))];
    const del = planRetention(items, NOW);
    expect(del).toEqual(['a34', 'a33', 'a32', 'a31', 'a30', 'm11', 'm10']);
  });

  it('pre-upgrade backups stay 90 days; the newest one always stays', () => {
    expect(planRetention([item('u1', 'pre-upgrade', 200), item('u2', 'pre-upgrade', 100), item('u3', 'pre-upgrade', 10), item('x', 'auto', 1), item('y', 'auto', 2)], NOW)).toEqual(['u1', 'u2']);
    expect(planRetention([item('only', 'pre-upgrade', 400), item('x', 'auto', 1), item('y', 'auto', 2), item('z', 'auto', 3)], NOW)).toEqual([]);
  });

  it('never leaves fewer than 3 verified backups, and never deletes the newest verified one', () => {
    // 32 auto of which only the 3 oldest are verified: those 3 are kept although they are beyond the 30.
    const items = Array.from({ length: 32 }, (_, i) => item(`a${i}`, 'auto', i, i >= 29));
    const del = planRetention(items, NOW);
    expect(del).not.toContain('a31');
    expect(del).not.toContain('a30');
    expect(del).not.toContain('a29');
    const kept = items.filter((i) => !del.includes(i.filename) && i.verified);
    expect(kept.length).toBeGreaterThanOrEqual(3);
  });

  it('a location with only 2 verified backups deletes none of them', () => {
    const items = [item('m0', 'manual', 1), item('m1', 'manual', 2), ...Array.from({ length: 12 }, (_, i) => item(`n${i}`, 'manual', 3 + i, false))];
    const del = planRetention(items, NOW);
    expect(del).not.toContain('m0');
    expect(del).not.toContain('m1');
    expect(del).toEqual(['n11', 'n10', 'n9', 'n8']);
  });

  it('failed files go after 7 days; recent failures stay for inspection', () => {
    expect(planRetention([item('f1', 'auto', 8, false, true), item('f2', 'auto', 2, false, true), item('a', 'auto', 1)], NOW)).toEqual(['f1']);
  });

  it('random lists: the newest verified is kept and at least min(3, verified) remain', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const kinds: RetentionItem['kind'][] = ['auto', 'manual', 'pre-upgrade', 'pre-restore'];
    for (let run = 0; run < 200; run++) {
      const n = Math.floor(rnd() * 80);
      const items = Array.from({ length: n }, (_, i) => item(`f${run}-${i}`, kinds[Math.floor(rnd() * 4)], rnd() * 300, rnd() > 0.2, rnd() > 0.9));
      const del = new Set(planRetention(items, NOW));
      const verified = items.filter((i) => i.verified && !i.failed).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const keptVerified = verified.filter((i) => !del.has(i.filename));
      expect(keptVerified.length).toBeGreaterThanOrEqual(Math.min(3, verified.length));
      if (verified[0]) expect(del.has(verified[0].filename)).toBe(false);
    }
  });
});
