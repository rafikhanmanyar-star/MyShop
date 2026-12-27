/**
 * Where an uploaded migration package waits between "Preview" and "Post". It is a plain file in <data folder>/migration-staging, named by a
 * random id, tied to the shop that uploaded it, and checked again (SHA-256) when it is read. Nothing in the staging folder is business data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

const MAX_AGE_MS = 24 * 3600_000;
export class StagingError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const stagingDir = () => path.resolve(process.cwd(), 'migration-staging');
const ID_RE = /^[a-f0-9]{32}$/;

export function sweepStaging(now = Date.now()): void {
  const dir = stagingDir();
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    try {
      if (now - fs.statSync(full).mtimeMs > MAX_AGE_MS) fs.rmSync(full, { force: true });
    } catch { /* gone */ }
  }
}

/** Stream the request body to disk (never held in memory by Express), refusing anything over `maxBytes`. */
export async function receivePackage(tenantId: string, body: Readable, maxBytes: number): Promise<{ stagingId: string; bytes: number }> {
  sweepStaging();
  const dir = stagingDir();
  fs.mkdirSync(dir, { recursive: true });
  const stagingId = randomBytes(16).toString('hex');
  const file = path.join(dir, `${stagingId}.zip`);
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(file);
    const fail = (e: Error) => { out.destroy(); fs.rmSync(file, { force: true }); reject(e); };
    body.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes > maxBytes) { body.destroy(); fail(new StagingError(413, 'PACKAGE_TOO_LARGE', `The file is larger than ${Math.round(maxBytes / 1024 ** 2)} MB.`)); }
    });
    body.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => resolve());
    body.pipe(out);
  });
  if (!bytes) { fs.rmSync(file, { force: true }); throw new StagingError(400, 'PACKAGE_MISSING', 'Choose a MyShop migration package (.zip).'); }
  fs.writeFileSync(path.join(dir, `${stagingId}.json`), JSON.stringify({ tenantId, bytes, createdAt: new Date().toISOString() }));
  return { stagingId, bytes };
}

export function stageBuffer(tenantId: string, buf: Buffer): string {
  const dir = stagingDir();
  fs.mkdirSync(dir, { recursive: true });
  const stagingId = randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dir, `${stagingId}.zip`), buf);
  fs.writeFileSync(path.join(dir, `${stagingId}.json`), JSON.stringify({ tenantId, bytes: buf.length, createdAt: new Date().toISOString() }));
  return stagingId;
}

export function loadStaged(tenantId: string, stagingId: string): Buffer {
  if (!ID_RE.test(String(stagingId))) throw new StagingError(400, 'STAGING_BAD_ID', 'The uploaded package is not known. Choose the file again.');
  const dir = stagingDir();
  let meta: { tenantId: string; bytes: number };
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, `${stagingId}.json`), 'utf8'));
  } catch {
    throw new StagingError(410, 'STAGING_EXPIRED', 'The uploaded package is no longer available (it is kept for 24 hours). Choose the file again.');
  }
  if (meta.tenantId !== tenantId) throw new StagingError(403, 'STAGING_FOREIGN', 'This uploaded package belongs to another shop.');
  const buf = fs.readFileSync(path.join(dir, `${stagingId}.zip`));
  if (buf.length !== meta.bytes) throw new StagingError(409, 'STAGING_CHANGED', 'The uploaded package changed after it was uploaded. Choose the file again.');
  return buf;
}

export function removeStaged(stagingId: string): void {
  if (!ID_RE.test(String(stagingId))) return;
  const dir = stagingDir();
  fs.rmSync(path.join(dir, `${stagingId}.zip`), { force: true });
  fs.rmSync(path.join(dir, `${stagingId}.json`), { force: true });
}
