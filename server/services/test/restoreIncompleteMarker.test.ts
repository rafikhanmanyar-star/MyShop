/** Review H-2: the shop stays locked after an incomplete restore even when no marker file can be written. No database. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uat29-marker-'));
const saved = process.env.BACKUP_DIR;
process.env.BACKUP_DIR = dir;
afterAll(() => { process.env.BACKUP_DIR = saved; fs.rmSync(dir, { recursive: true, force: true }); });

it('refuses changes in this process when the marker cannot be written, and a completed restore lifts it', async () => {
  const svc = await import('../backupService.js');
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
  try {
    svc.markRestoreIncomplete('myshop_x_20261226-080000_1.2.16_pre-restore.dump');
  } finally { write.mockRestore(); }
  expect(fs.existsSync(path.join(dir, '.restore-incomplete.json'))).toBe(false);
  expect(svc.restoreIncomplete()?.safetyBackup).toBe('myshop_x_20261226-080000_1.2.16_pre-restore.dump');
  let status = 0; let passed = false;
  svc.restoreIncompleteGuard({ method: 'POST', path: '/shop/sales' }, { status(n: number) { status = n; return this; }, json() { /* body */ } }, () => { passed = true; });
  expect({ status, passed }).toEqual({ status: 423, passed: false });
  expect(String(log.mock.calls.at(-1))).toMatch(/memory only/);
  svc.clearRestoreIncomplete();
  expect(svc.restoreIncomplete()).toBeNull();
  log.mockRestore();
});

it('review H-8: an unreachable backup folder never stops a healthy shop; an incomplete restore stays locked through the other copy', async () => {
  const svc = await import('../backupService.js');
  const blocker = path.join(dir, 'not-a-folder');
  fs.writeFileSync(blocker, 'x');
  process.env.BACKUP_DIR = path.join(blocker, 'backups'); // cannot exist: its parent is a file
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(svc.restoreIncomplete()).toBeNull();
    let passed = false;
    svc.restoreIncompleteGuard({ method: 'POST', path: '/shop/sales' }, { status() { return this; }, json() { /* body */ } }, () => { passed = true; });
    expect(passed).toBe(true);
    svc.markRestoreIncomplete('s.dump');
    expect(fs.existsSync(path.join(process.cwd(), '.restore-incomplete.json'))).toBe(true); // the program-folder copy
    svc.clearRestoreIncomplete(); // forget this process's copy; the file alone must still lock
    await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(path.join(process.cwd(), '.restore-incomplete.json'), JSON.stringify({ safetyBackup: 's.dump', since: new Date().toISOString() }));
    expect(svc.restoreIncomplete()?.safetyBackup).toBe('s.dump');
  } finally {
    fs.rmSync(path.join(process.cwd(), '.restore-incomplete.json'), { force: true });
    process.env.BACKUP_DIR = dir;
    log.mockRestore();
  }
  expect(svc.restoreIncomplete()).toBeNull();
});

it('review H-9: a lock copy left where a completed restore could not reach is older than the clearing and never locks again', async () => {
  const svc = await import('../backupService.js');
  const inBackups = path.join(dir, '.restore-incomplete.json');
  const inHome = path.join(process.cwd(), '.restore-incomplete.json');
  try {
    const old = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(inBackups, JSON.stringify({ safetyBackup: 'old.dump', since: old })); // the folder that was away
    fs.writeFileSync(inHome, JSON.stringify({ clearedAt: new Date().toISOString() })); // the restore that completed
    expect(svc.restoreIncomplete()).toBeNull();
    // a newer lock than the last clearing still locks
    fs.writeFileSync(inBackups, JSON.stringify({ safetyBackup: 'new.dump', since: new Date(Date.now() + 1000).toISOString() }));
    expect(svc.restoreIncomplete()?.safetyBackup).toBe('new.dump');
    // a completed restore writes its clearing time to every copy it can reach
    svc.clearRestoreIncomplete();
    expect(JSON.parse(fs.readFileSync(inBackups, 'utf8'))).toHaveProperty('clearedAt');
    expect(JSON.parse(fs.readFileSync(inHome, 'utf8'))).toHaveProperty('clearedAt');
    expect(svc.restoreIncomplete()).toBeNull();
  } finally {
    fs.rmSync(inBackups, { force: true });
    fs.rmSync(inHome, { force: true });
  }
});
