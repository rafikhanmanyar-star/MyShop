import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | null = null;

/**
 * App version reported by `/api/health`. MYSHOP_APP_VERSION (set by Electron) wins; otherwise the
 * server package.json (resolved from both `config/` and `dist/config/`).
 */
export function getAppVersion(): string {
  if (cached !== null) return cached;
  const fromEnv = (process.env.MYSHOP_APP_VERSION || '').trim();
  if (fromEnv) return (cached = fromEnv);
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.resolve(here, rel), 'utf8'));
      if (pkg?.name === 'myshop-api' && typeof pkg.version === 'string') return (cached = pkg.version);
    } catch {
      // try next location
    }
  }
  return (cached = 'unknown');
}
