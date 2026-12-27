/**
 * The "data epoch" of this installation: an opaque id that changes whenever the shop's data is REPLACED (a Full Shop Restore, a whole-database
 * restore, "Restore previous state"). Screens (the desktop app's profile, a browser) remember business context - the selected branch,
 * the assigned terminal, an offline copy of the catalogue - that refers to records which a replacement may have deleted. A screen that finds a
 * different epoch than the one it last saw drops that context and resolves it again. The epoch lives in a file next to the data folder, not in
 * the database, so a database replacement cannot bring an old value back.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const file = () => path.join(process.cwd(), 'data-epoch.json');

interface EpochFile { epoch: string; at: string; reason: string }

function write(reason: string): EpochFile {
  const v: EpochFile = { epoch: crypto.randomUUID(), at: new Date().toISOString(), reason };
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v));
  fs.renameSync(tmp, file());
  return v;
}

/** The current epoch (created on first use). */
export function getDataEpoch(): string {
  try {
    const v = JSON.parse(fs.readFileSync(file(), 'utf8')) as EpochFile;
    if (typeof v.epoch === 'string' && v.epoch) return v.epoch;
  } catch { /* absent or unreadable: start one */ }
  try { return write('initial').epoch; } catch { return 'unavailable'; }
}

/** The shop's data was replaced: every screen must re-resolve its business context. Never throws (the restore itself has succeeded). */
export function bumpDataEpoch(reason: string): string {
  try { return write(reason).epoch; } catch { return 'unavailable'; }
}
