// Source guard: the Internet flag may be read in exactly one place (config/connectivity.ts). Every other module asks canReachServer() /
// useOnline(), which are edition-aware. A direct `navigator.onLine` anywhere else would re-introduce the 1.2.6-uat defect (Standalone screens
// switched off when Wi-Fi is off) without any test noticing, because tests run with the flag true.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(process.cwd(), 'src');
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('no direct navigator.onLine gating', () => {
  const files = walk(SRC).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f));

  it('only config/connectivity.ts reads navigator.onLine', () => {
    const offenders = files
      .filter((f) => relative(SRC, f).split(sep).join('/') !== 'config/connectivity.ts')
      .filter((f) => /\bnavigator\s*\.\s*onLine\b|\bnavigator\s*\[\s*['"]onLine['"]\s*\]|\bonLine\s*[}:=]\s*navigator\b/.test(strip(readFileSync(f, 'utf8'))))
      .map((f) => relative(SRC, f).split(sep).join('/'));
    expect(offenders).toEqual([]);
  });

  it('the guard looks at the real source (it found the helper itself)', () => {
    const helper = files.find((f) => relative(SRC, f).split(sep).join('/') === 'config/connectivity.ts');
    expect(helper).toBeTruthy();
    expect(/navigator\.onLine/.test(readFileSync(helper as string, 'utf8'))).toBe(true);
    expect(files.length).toBeGreaterThan(300);
  });

  it("no code listens to the window 'online'/'offline' events to switch a Standalone screen off, except the Cloud-only hook", () => {
    const listeners = files
      .filter((f) => /addEventListener\(\s*['"](online|offline)['"]/.test(strip(readFileSync(f, 'utf8'))))
      .map((f) => relative(SRC, f).split(sep).join('/'))
      .sort();
    // useOnline: Cloud only (returns true at once in Standalone). The two sync services only trigger a catch-up push when the browser comes back.
    expect(listeners).toEqual(['hooks/useOnline.ts', 'services/expenseSyncService.ts', 'services/productSyncService.ts']);
  });
});
