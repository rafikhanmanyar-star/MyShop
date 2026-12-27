// WP-03 + multi-user fix: permissions on %ProgramData%\MyShop (elevated, from --provision). Inheritance from ProgramData
// is removed. The MyShop API and PostgreSQL run as NetworkService, so no Windows user needs the data or the secrets:
//   whole tree   : Administrators + SYSTEM full control; NetworkService modify (API, PostgreSQL, backups, uploads)
//   data root    : INTERACTIVE (any user signed in at this PC) may open the folder itself, nothing below it
//   config\      : INTERACTIVE modify (runtime.json: the first-start choice; counter.key: a counter's pairing)
//   config\.env  : Administrators + SYSTEM full, NetworkService read — no Windows user can read the passwords
//   logs\        : INTERACTIVE read (the start screen shows the last lines when something fails)
//   pgdata, backups, uploads: no access for Windows users (backups hold the whole shop's data)
// SIDs are used so this works on any Windows language.
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const SID = { admins: '*S-1-5-32-544', system: '*S-1-5-18', networkService: '*S-1-5-20', interactive: '*S-1-5-4', users: '*S-1-5-32-545' };

function icacls(target, args) {
  const r = spawnSync('icacls.exe', [target, ...args], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`icacls ${target} ${args.join(' ')}: ${(r.stdout + r.stderr).trim()}`);
  return r.stdout;
}

function currentUser() {
  const r = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const m = (r.stdout || '').match(/"([^"]+)","(S-[\d-]+)"/);
  return m ? { name: m[1], sid: `*${m[2]}` } : null;
}

function applyAcls(paths) {
  // /reset on the subfolders clears explicit entries left by an earlier version (e.g. the installing user).
  icacls(paths.dataRoot, ['/inheritance:r', '/grant:r', `${SID.admins}:(OI)(CI)F`, `${SID.system}:(OI)(CI)F`, `${SID.networkService}:(OI)(CI)M`, `${SID.interactive}:(RX)`]);
  for (const d of [paths.pgdata, paths.config, paths.backups, paths.logs, paths.uploads]) icacls(d, ['/reset', '/T', '/C', '/Q']);
  icacls(paths.config, ['/grant', `${SID.interactive}:(OI)(CI)M`]);
  icacls(paths.logs, ['/grant', `${SID.interactive}:(OI)(CI)RX`]);
  icacls(paths.envFile, ['/inheritance:r', '/grant:r', `${SID.admins}:F`, `${SID.system}:F`, `${SID.networkService}:R`]);
  return { interactive: SID.interactive };
}

// ---- "may the database service open its own data folder?" (checked BEFORE the service is started) ----------------------------
// Physical gate 2026-10-13: the service (NetworkService) was started before applyAcls had run, so on a Windows whose
// %ProgramData% is not permissive, PostgreSQL had no rights on its data folder. The grant now happens right after initdb and
// this check proves it from the folder's real security descriptor (SDDL: SIDs, so it works on any Windows language).
const MODIFY_MASK = 0x1301bf; // the rights icacls prints as (M): read, write, execute, delete
const RIGHT_ALIASES = { FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000 };
const ACE = /\(([A-Za-z]+);([A-Z]*);([^;]*);[^;]*;[^;]*;([^)]*)\)/g;

function rightsMask(text) {
  const t = String(text || '').trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  let mask = 0;
  for (let i = 0; i + 1 < t.length; i += 2) mask |= RIGHT_ALIASES[t.slice(i, i + 2)] || 0;
  return mask >>> 0;
}

/** SDDL text -> { present, modify, inherits, denied } for NetworkService (SID S-1-5-20, alias NS). Pure. */
function networkServiceAccessFromSddl(sddl) {
  const out = { present: false, modify: false, inherits: false, denied: false };
  for (const m of String(sddl || '').matchAll(ACE)) {
    const [, type, flags, rights, sid] = m;
    if (sid !== 'NS' && sid !== 'S-1-5-20') continue;
    const mask = rightsMask(rights);
    if (/^(D|XD|OD)$/.test(type)) { out.denied = true; continue; }
    if (!/^(A|XA|OA)$/.test(type)) continue;
    out.present = true;
    const full = (mask & MODIFY_MASK) === MODIFY_MASK || (mask & 0x10000000) !== 0; // GA = everything
    if (full) { out.modify = true; if (flags.includes('OI') && flags.includes('CI')) out.inherits = true; }
  }
  return out;
}

/** Reads a folder's SDDL with icacls /save (UTF-16 file). Returns null when it cannot be read. */
function readSddl(target) {
  const fs = require('fs'); const os = require('os');
  const tmp = path.join(os.tmpdir(), `myshop-sddl-${process.pid}-${Date.now()}.txt`);
  try {
    const r = spawnSync('icacls.exe', [target, '/save', tmp, '/q'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status !== 0 || !fs.existsSync(tmp)) return null;
    const buf = fs.readFileSync(tmp);
    return buf[0] === 0xff && buf[1] === 0xfe ? buf.slice(2).toString('utf16le') : buf.toString('utf16le');
  } catch { return null; } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* temp file */ } }
}

/**
 * Can NetworkService read, write and create files in the data folder (inherited by everything inside it), and enter its
 * parent? 'ok' | 'missing' (readable, and the access is not there) | 'unreadable' (could not be inspected: not a failure).
 */
function serviceAccess(paths, { read = readSddl } = {}) {
  const data = read(paths.pgdata);
  if (data === null || data === undefined) return { state: 'unreadable', detail: 'the permissions of the data folder could not be read' };
  const a = networkServiceAccessFromSddl(data);
  if (a.denied) return { state: 'missing', detail: 'NetworkService is explicitly denied on the data folder', access: a };
  if (!a.modify || !a.inherits) return { state: 'missing', detail: a.present ? 'NetworkService has less than modify access on the data folder (or not inherited by its files)' : 'NetworkService has no permission entry on the data folder', access: a };
  const root = read(paths.dataRoot);
  if (root !== null && root !== undefined && !networkServiceAccessFromSddl(root).present) return { state: 'missing', detail: 'NetworkService cannot enter the MyShop data folder', access: a };
  return { state: 'ok', detail: 'NetworkService has modify access, inherited by everything in the data folder', access: a };
}

/** Throws (plain words) when the database service account would be unable to use its data folder. Called before the service starts. */
function assertServiceAccess(paths, opts) {
  const r = serviceAccess(paths, opts);
  if (r.state === 'missing') {
    throw new Error(`The database service account (NetworkService) has no access to the database folder ${paths.pgdata} (${r.detail}). MyShop stopped before starting the database service.`);
  }
  return r;
}

/** Human-readable ACLs (for the evidence file). */
function describeAcls(paths) {
  return [paths.dataRoot, paths.pgdata, paths.config, paths.envFile, path.join(paths.config, 'runtime.json'), paths.backups, paths.logs]
    .map((p) => { const r = spawnSync('icacls.exe', [p], { encoding: 'utf8', windowsHide: true }); return (r.stdout || r.stderr || '').trim(); })
    .join('\n\n');
}

module.exports = { SID, applyAcls, describeAcls, currentUser, networkServiceAccessFromSddl, rightsMask, serviceAccess, assertServiceAccess, readSddl };
