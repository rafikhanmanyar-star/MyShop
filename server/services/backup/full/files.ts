/**
 * Tenant-owned files of a Full Shop Backup (decisions D14/U6). Only files NAMED by an exported row are ever fetched: nothing is
 * listed, crawled or copied from a directory. Every file is recorded with its owning rows, original reference, destination
 * path, size, SHA-256 and the type found by its signature. No absolute address or filesystem path of the source survives as a
 * storage reference: the backup stores content-addressed names, and the restore points rows at local `/uploads/...` paths.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inspectImage } from '../../migration/packageFormat.js';

/** Columns that name a file, and the upload folders a shop may own. Anything else a row names is reported, never fetched. */
export const FILE_COLUMNS: { table: string; column: string; feature: 'catalogue' | 'identity' | 'expense' }[] = [
  { table: 'shop_products', column: 'image_url', feature: 'catalogue' },
  { table: 'categories', column: 'mobile_icon_url', feature: 'catalogue' },
  { table: 'shop_brands', column: 'logo_url', feature: 'catalogue' },
  { table: 'tenants', column: 'logo_url', feature: 'identity' },
  { table: 'tenant_branding', column: 'logo_url', feature: 'identity' },
  { table: 'tenant_branding', column: 'logo_dark_url', feature: 'identity' },
  { table: 'pos_receipt_settings', column: 'logo_url', feature: 'identity' },
  { table: 'expenses', column: 'attachment_url', feature: 'expense' },
];
export const ALLOWED_UPLOAD_DIRS = new Set(['product', 'category', 'expense']);

export interface FileRef { table: string; column: string; rowId: string; value: string }

export type FileStatus = 'included' | 'missing' | 'corrupt' | 'rejected';

export interface FileRecord {
  /** Logical path on the source (`/uploads/product/x.jpg`); the original absolute address, if any, is only evidence. */
  logicalPath: string;
  status: FileStatus;
  reason?: string;
  /** Content-addressed entry name when included. */
  entry?: string;
  sha256?: string;
  size?: number;
  /** Type found by the file signature, not the extension. */
  ext?: string;
  mediaType?: string;
  originalExtension: string;
  /** Hosts of absolute addresses that named this file (evidence only). */
  originalHosts: string[];
  owners: { table: string; column: string; rowId: string }[];
}

export type FetchResult = { data: Buffer } | { missing: string };
export interface FilesSource {
  readonly describe: string;
  fetch(logicalPath: string): Promise<FetchResult>;
}

/** Files from a local `uploads` folder (a Standalone shop; an isolated copy). */
export class LocalFilesSource implements FilesSource {
  readonly describe: string;
  constructor(private root: string) {
    this.describe = 'local uploads folder';
  }
  async fetch(logicalPath: string): Promise<FetchResult> {
    const rel = logicalPath.replace(/^\/uploads\//, '');
    const full = path.resolve(this.root, rel);
    if (!full.startsWith(path.resolve(this.root) + path.sep)) return { missing: 'path outside the uploads folder' };
    try {
      if (!fs.statSync(full).isFile()) return { missing: 'not a file' };
      return { data: fs.readFileSync(full) };
    } catch {
      return { missing: 'file not found' };
    }
  }
}

/** Public GETs of exactly the named paths from the source's own API origin (read-only; no listing, no crawl). */
export class HttpFilesSource implements FilesSource {
  readonly describe: string;
  constructor(private opts: { origin: string; timeoutMs?: number; maxBytes?: number; retries?: number }) {
    this.describe = `GET ${new URL(opts.origin).host}`;
  }
  async fetch(logicalPath: string): Promise<FetchResult> {
    const url = new URL(logicalPath.split('/').map(encodeURIComponent).join('/').replace(/^%2F/, '/'), this.opts.origin);
    const max = this.opts.maxBytes ?? 64 * 1024 * 1024;
    let last = 'unreachable';
    for (let attempt = 0; attempt <= (this.opts.retries ?? 2); attempt++) {
      try {
        const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000), redirect: 'error' });
        if (res.status === 404) return { missing: 'not found at the source (404)' };
        if (!res.ok) { last = `HTTP ${res.status}`; continue; }
        const len = Number(res.headers.get('content-length') ?? 0);
        if (len > max) return { missing: `larger than ${max} bytes` };
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > max) return { missing: `larger than ${max} bytes` };
        return { data: buf };
      } catch (e: any) {
        last = String(e?.cause?.code ?? e?.name ?? 'error');
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    return { missing: `could not be fetched (${last})` };
  }
}

/** A reference value → the logical path of the file, or why it is not one of the shop's files. */
export function normalizeFileRef(value: string): { logicalPath: string; host?: string } | { reason: string } {
  const raw = String(value).trim().split('#')[0];
  if (!raw) return { reason: 'empty reference' };
  let p = raw;
  let host: string | undefined;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      p = u.pathname;
      host = u.host;
    } catch {
      return { reason: 'unreadable address' };
    }
  } else {
    p = raw.split('?')[0];
  }
  try {
    p = decodeURIComponent(p);
  } catch {
    return { reason: 'unreadable path' };
  }
  if (!p.startsWith('/uploads/') || p.includes('\\') || p.split('/').some((s) => s === '..' || s === '.')) return { reason: 'not a path under /uploads/' };
  const parts = p.split('/').filter(Boolean); // uploads, dir, file...
  if (parts.length < 3 || !ALLOWED_UPLOAD_DIRS.has(parts[1])) return { reason: `folder ${parts[1] ?? ''} is not a shop-owned upload folder` };
  return { logicalPath: '/' + parts.join('/'), ...(host ? { host } : {}) };
}

const MEDIA: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', pdf: 'application/pdf' };

/** Type by signature. Images are checked for being intact; a PDF by its header/trailer; anything else is reported, never guessed. */
export function sniffFile(buf: Buffer): { ext: string; mediaType: string; intact: boolean } | null {
  const img = inspectImage(buf);
  if (img) return { ext: img.ext, mediaType: MEDIA[img.ext], intact: img.intact };
  if (buf.length > 8 && buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { ext: 'pdf', mediaType: MEDIA.pdf, intact: buf.subarray(Math.max(0, buf.length - 1024)).toString('latin1').includes('%%EOF') };
  }
  return null;
}

export const sha256Buf = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');
export const contentEntryName = (sha: string, ext: string): string => `files/${sha.slice(0, 2)}/${sha}.${ext}`;
