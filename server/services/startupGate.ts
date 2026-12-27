/**
 * uat.31 R-6: what the offline editions do with the database at start-up. Normally: run the update (migrations); a failure
 * stops the server, as before. When the last restore did not finish (or was interrupted: the marker is on disk), the data
 * may be half restored: the update is NOT run and nothing here may stop the server, so it comes up locked (changes refused,
 * the red warning shown, sign-in and Backup & restore working) and a restore that completes runs the update and lifts the
 * lock (backupService.restoreBackup).
 */
import { restoreIncomplete } from './backupService.js';

export interface StartupSteps {
  runMigrations: () => Promise<unknown>;
  /** Everything after the update that reads the shop's data (time zone, interrupted Full Backup restores…). */
  afterMigrations: () => Promise<unknown>;
  log?: (msg: string) => void;
}

export async function prepareDatabase(steps: StartupSteps): Promise<{ locked: boolean }> {
  const log = steps.log ?? ((m: string) => console.error(m));
  const lock = restoreIncomplete();
  if (!lock) {
    await steps.runMigrations();
    await steps.afterMigrations();
    return { locked: false };
  }
  log(`⚠️ The last restore did not finish${lock.inProgress ? ' (it was interrupted)' : ''}. MyShop starts locked: the update is not run on the half-restored data, changes are refused, and sign-in and Settings › Backup & restore work. Restore the safety backup ${lock.safetyBackup || '(see the backup folder)'} or any good backup to recover; the update then runs and the lock is lifted.`);
  try { await steps.afterMigrations(); } catch (e: any) { log(`[startup] skipped while locked: ${e?.message ?? e}`); }
  return { locked: true };
}
