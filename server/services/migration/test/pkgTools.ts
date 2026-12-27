/** Test helpers: take an exported package apart, change it, and put it back together with every hash consistent (or deliberately not). */
import { randomUUID } from 'node:crypto';
import { writeZip, type ZipEntry } from '../../portable/zip.js';
import { computeTotals, contentHashOf, readPackage, sha256, type ParsedPackage } from '../packageFormat.js';

export function repack(zip: Buffer, mutate: (p: ParsedPackage) => void, opts: { keepTotals?: boolean; newId?: boolean | string } = {}): Buffer {
  const p = readPackage(zip);
  mutate(p);
  const entries: ZipEntry[] = [];
  for (const [name, data] of p.files) if (name.startsWith('images/')) entries.push({ name, data });
  const j = (v: unknown) => Buffer.from(JSON.stringify(v));
  entries.push(
    { name: 'data/skus.json', data: j(p.skus) }, { name: 'data/categories.json', data: j(p.categories) }, { name: 'data/warehouses.json', data: j(p.warehouses) },
    { name: 'data/stock.json', data: j(p.stock) }, { name: 'data/batches.json', data: j(p.batches) }, { name: 'data/image-map.json', data: j(p.images) }
  );
  const files: Record<string, { sha256: string; bytes: number }> = {};
  for (const e of entries) files[e.name] = { sha256: sha256(e.data), bytes: e.data.length };
  const manifest = { ...p.manifest, files, contentHash: contentHashOf(files) };
  if (!opts.keepTotals) manifest.totals = computeTotals(p);
  if (opts.newId) manifest.packageId = typeof opts.newId === 'string' ? opts.newId : randomUUID();
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  return writeZip(entries);
}
