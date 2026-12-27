import { getBackupService, restoreIncomplete } from '../backupService.js';

/**
 * WP-12 automatic backups on the database PC (Simple, Network Main PC):
 *  - every day at the chosen time (default 23:30), once;
 *  - a PC that was off at that time: within 5 minutes of the next start, when the newest verified backup is older
 *    than 26 hours.
 * One backup at a time (the service queues them). Failures are logged and shown in Settings › Backup.
 */
const TICK_MS = 60_000;
const CATCH_UP_AFTER_MS = 5 * 60_000;

export function dueForScheduledBackup(now: Date, dailyTime: string, lastAutoAt: Date | null): boolean {
  const [h, m] = dailyTime.split(':').map(Number);
  const todayAt = new Date(now);
  todayAt.setHours(h, m, 0, 0);
  if (now < todayAt) return false;
  return !lastAutoAt || lastAutoAt < todayAt;
}

export function startBackupScheduler(log: (msg: string) => void = console.log): () => void {
  const startedAt = Date.now();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const svc = getBackupService();
      // review H-6: while the last restore is incomplete the data is not a shop worth keeping, and a new automatic
      // backup could push a good one out of retention. The owner can still make one by hand.
      if (restoreIncomplete()) return;
      const [settings, list] = await Promise.all([svc.getSettings(), svc.listBackups()]);
      const lastAuto = list.find((b) => b.kind === 'auto' && b.verified);
      const lastVerified = list.find((b) => b.verified);
      const now = new Date();
      const scheduled = dueForScheduledBackup(now, settings.dailyTime, lastAuto ? new Date(lastAuto.createdAt) : null);
      const catchUp = Date.now() - startedAt >= CATCH_UP_AFTER_MS && (!lastVerified || now.getTime() - new Date(lastVerified.createdAt).getTime() > 26 * 3_600_000);
      if (scheduled || catchUp) {
        const r = await svc.createBackup('auto');
        log(`[backup] automatic backup ${r.filename} (${Math.round(r.sizeInBytes / 1024)} KB)${r.secondCopy ? `, copied to ${r.secondCopy}` : ''}`);
      }
    } catch (e: any) {
      log(`[backup] automatic backup failed: ${e?.message || e}`);
    } finally {
      running = false;
    }
  };
  const id = setInterval(() => void tick(), TICK_MS);
  return () => clearInterval(id);
}
