/**
 * Test helper: databases that look like a freshly set-up Standalone shop (the "empty" destination of a restore).
 *
 * `fb_seeded_tpl_<level>` is made once from the clean migrated template (`fb_tpl`, override FB_TEMPLATE_DB) by running the REAL first-run
 * setup (scripts/full-backup/seed-footprint.ts) in a child process, then cloned for every test, so the destination has exactly the seed
 * rows a real shop has (owner, 104 seeded accounts, branch, store, terminal, settings).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { OWNERSHIP } from '../ownership.js';
import { adminUrl, dbUrl } from './cloudShape.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '../../../..');
export const SEEDED = `fb_seeded_tpl_${OWNERSHIP.schemaLevel}`;

async function admin<T>(baseUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl(baseUrl) });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

export async function ensureSeededTemplate(baseUrl: string): Promise<string> {
  const exists = await admin(baseUrl, async (c) => (await c.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [SEEDED])).rows.length > 0);
  if (exists) return SEEDED;
  const clean = process.env.FB_TEMPLATE_DB ?? 'fb_tpl';
  await admin(baseUrl, async (c) => { await c.query(`CREATE DATABASE "${SEEDED}" TEMPLATE "${clean}"`); });
  const r = spawnSync('npx', ['tsx', 'scripts/full-backup/seed-footprint.ts'], {
    cwd: serverDir, shell: true, encoding: 'utf8', timeout: 180_000,
    env: { ...process.env, DATABASE_URL: dbUrl(baseUrl, SEEDED), MYSHOP_EDITION: 'simple' },
  });
  if (r.status !== 0) {
    await admin(baseUrl, async (c) => { await c.query(`DROP DATABASE IF EXISTS "${SEEDED}" WITH (FORCE)`); });
    throw new Error(`seeding the template database failed: ${r.stdout}\n${r.stderr}`.slice(0, 2000));
  }
  return SEEDED;
}

/** A fresh, seed-only destination database named `name`. */
export async function cloneSeeded(baseUrl: string, name: string): Promise<string> {
  await ensureSeededTemplate(baseUrl);
  await admin(baseUrl, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await c.query(`CREATE DATABASE "${name}" TEMPLATE "${SEEDED}"`);
  });
  return dbUrl(baseUrl, name);
}
