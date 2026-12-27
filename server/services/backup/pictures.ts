/**
 * Backup of the product pictures (1.2.9-uat). A database dump alone cannot bring a shop back: the pictures live as files in
 * <data folder>/uploads/product and are only referenced by the database. Every backup now carries a copy of that folder next to the dump:
 *
 *   <dump>.pictures/PICTURES.json            { files: { "product/x.jpg": { sha256, bytes } }, count, bytes }
 *   <dump>.pictures/product/<file>           the pictures: a REAL copy of each live file. A file identical to the same one in the previous backup
 *                                            is a hard link to THAT backup's copy (backup files are never modified, only deleted), so many
 *                                            backups cost little disk. A live picture is never linked: editing it in place cannot change a backup.
 *
 * The manifest is hashed into the dump's sidecar; a restore checks every picture against it BEFORE anything is changed, then puts the
 * database AND the pictures back to the state of the backup (pictures added since are removed; they are in the pre-restore backup).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Every folder of <uploads> the shop writes to: product pictures, category icons, expense attachments. */
export const PICTURE_FOLDERS = ['product', 'category', 'expense'] as const;
/** A manifest written before 1.2.12 has no `folders`: it covered the product folder only, and a restore must not touch the others. */
export const LEGACY_PICTURE_FOLDERS = ['product'] as const;
export const uploadsRoot = () => path.resolve(process.cwd(), 'uploads');
export const picturesDirOf = (dumpFile: string) => `${dumpFile}.pictures`;

export interface PictureManifest {
  /** The folders this snapshot covers (restore changes only these). */
  folders?: string[];
  files: Record<string, { sha256: string; bytes: number }>;
  count: number;
  bytes: number;
}
export interface PictureSummary { count: number; bytes: number; manifestSha256: string; method: 'copy' | 'reuse' | 'mixed' | 'none' }

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name).sort();
}

/**
 * Copy the picture folders into `destDir` and write PICTURES.json. `reuseFrom` = the pictures folder of an earlier backup: a file that is
 * byte-identical there (same SHA-256) is hard-linked to it instead of copied again. `forceCopy` = never link (a second location, another disk).
 */
export async function snapshotPictures(destDir: string, opts: { root?: string; reuseFrom?: string | null; forceCopy?: boolean } = {}): Promise<PictureSummary> {
  const root = opts.root ?? uploadsRoot();
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  const prev = !opts.forceCopy && opts.reuseFrom ? readPictureManifest(opts.reuseFrom) : null;
  const manifest: PictureManifest = { folders: [...PICTURE_FOLDERS], files: {}, count: 0, bytes: 0 };
  let reused = 0;
  let copied = 0;
  for (const folder of PICTURE_FOLDERS) {
    const src = path.join(root, folder);
    const names = listFiles(src);
    if (names.length) fs.mkdirSync(path.join(destDir, folder), { recursive: true });
    for (const name of names) {
      const rel = `${folder}/${name}`;
      const from = path.join(src, name);
      const to = path.join(destDir, folder, name);
      let sha = await sha256File(from);
      const bytes = fs.statSync(from).size;
      const was = prev?.files[rel];
      let done = false;
      if (was && was.sha256 === sha && was.bytes === bytes && opts.reuseFrom) {
        try {
          fs.linkSync(path.join(opts.reuseFrom, rel), to);
          // what we linked is what the previous manifest says it is
          if (fs.statSync(to).size === bytes && (await sha256File(to)) === sha) { done = true; reused += 1; } else fs.rmSync(to, { force: true });
        } catch { fs.rmSync(to, { force: true }); }
      }
      if (!done) {
        fs.copyFileSync(from, to);
        const after = await sha256File(to);
        if (after !== sha) {
          // the live file changed while it was copied: take it once more; a file that keeps changing is not a picture we can back up
          fs.copyFileSync(from, to);
          const again = await sha256File(to);
          if (again !== (await sha256File(from))) throw new Error(`${rel} keeps changing while it is copied`);
          sha = again;
        }
        copied += 1;
      }
      manifest.files[rel] = { sha256: sha, bytes };
      manifest.count += 1;
      manifest.bytes += bytes;
    }
  }
  const text = JSON.stringify(manifest);
  fs.writeFileSync(path.join(destDir, 'PICTURES.json'), text);
  return {
    count: manifest.count, bytes: manifest.bytes, manifestSha256: crypto.createHash('sha256').update(text).digest('hex'),
    method: manifest.count === 0 ? 'none' : reused && copied ? 'mixed' : reused ? 'reuse' : 'copy',
  };
}

/** The newest earlier backup's pictures folder in `backupDir` (the one a new backup may share unchanged files with), or null. */
export function newestPicturesDir(backupDir: string): string | null {
  try {
    const dirs = fs.readdirSync(backupDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.endsWith('.pictures') && fs.existsSync(path.join(backupDir, e.name, 'PICTURES.json')));
    dirs.sort((a, b) => fs.statSync(path.join(backupDir, b.name)).mtimeMs - fs.statSync(path.join(backupDir, a.name)).mtimeMs);
    return dirs.length ? path.join(backupDir, dirs[0].name) : null;
  } catch {
    return null;
  }
}

export function readPictureManifest(dir: string): PictureManifest | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'PICTURES.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Every picture of a backup is there and unchanged (and the manifest is the one the sidecar recorded). */
export async function verifyPictures(dir: string, expectedManifestSha?: string): Promise<{ ok: boolean; problems: string[]; count: number }> {
  const problems: string[] = [];
  const m = readPictureManifest(dir);
  if (!m) return { ok: false, problems: ['the pictures list (PICTURES.json) is missing'], count: 0 };
  if (expectedManifestSha) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'PICTURES.json'), 'utf8')).digest('hex');
    if (actual !== expectedManifestSha) problems.push('the pictures list does not match the backup record');
  }
  for (const [rel, f] of Object.entries(m.files)) {
    const full = path.join(dir, rel);
    try {
      if (fs.statSync(full).size !== f.bytes || (await sha256File(full)) !== f.sha256) problems.push(`${rel} has changed`);
    } catch {
      problems.push(`${rel} is missing`);
    }
    if (problems.length >= 20) break;
  }
  return { ok: problems.length === 0, problems, count: m.count };
}

/** Make <uploads>/<folders> exactly the backup's pictures: missing or different files are copied back, files that were not in the backup are removed. */
export async function restorePictures(dir: string, opts: { root?: string } = {}): Promise<{ restored: number; unchanged: number; removed: number }> {
  const root = opts.root ?? uploadsRoot();
  const m = readPictureManifest(dir);
  if (!m) throw new Error('the pictures list (PICTURES.json) is missing');
  let restored = 0;
  let unchanged = 0;
  let removed = 0;
  for (const folder of m.folders ?? LEGACY_PICTURE_FOLDERS) {
    const target = path.join(root, folder);
    fs.mkdirSync(target, { recursive: true });
    const wanted = new Set(Object.keys(m.files).filter((k) => k.startsWith(`${folder}/`)).map((k) => k.slice(folder.length + 1)));
    for (const name of wanted) {
      const f = m.files[`${folder}/${name}`];
      const to = path.join(target, name);
      let same = false;
      try { same = fs.statSync(to).size === f.bytes && (await sha256File(to)) === f.sha256; } catch { same = false; }
      if (same) { unchanged += 1; continue; }
      const tmp = `${to}.restore-tmp`;
      fs.copyFileSync(path.join(dir, folder, name), tmp);
      fs.renameSync(tmp, to);
      restored += 1;
    }
    for (const name of listFiles(target)) {
      if (!wanted.has(name)) { fs.rmSync(path.join(target, name), { force: true }); removed += 1; }
    }
  }
  return { restored, unchanged, removed };
}

/** A real copy of a backup's pictures folder (second location). */
export function copyPicturesDir(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, dereference: true });
}
