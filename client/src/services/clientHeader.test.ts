import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * CB-2: the server tells an out-of-date staff screen to reload when a browser request to the staff API has no
 * X-MyShop-Client header. apiClient sends it on every call; this guards the calls that bypass apiClient, so the
 * current screen is never mistaken for an old one once MYSHOP_CLIENT_GATE is on.
 */
const SRC = join(__dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

describe('every direct call to the staff API sends X-MyShop-Client', () => {
  it('each fetch( to /shop/ or /auth/ outside apiClient passes CLIENT_HEADER; no EventSource, XHR or sendBeacon to them', () => {
    const missing: string[] = [];
    for (const f of files(SRC)) {
      const rel = relative(SRC, f).replace(/\\/g, '/');
      if (rel === 'services/apiClient.ts') continue;
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\bfetch\(/g)) {
        // The URL is in the call; the headers may be built just before it (as in settingsApi.releaseOnUnload).
        if (!/\/(shop|auth)\b/.test(text.slice(m.index!, m.index! + 400))) continue;
        const around = text.slice(Math.max(0, m.index! - 700), m.index! + 900);
        if (!/CLIENT_HEADER/.test(around)) missing.push(`${rel}:${text.slice(0, m.index).split('\n').length}`);
      }
      for (const m of text.matchAll(/new EventSource\(|new XMLHttpRequest\(|sendBeacon\(/g)) {
        missing.push(`${rel}:${text.slice(0, m.index).split('\n').length} (${m[0]})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
