/**
 * WP-12 retention (pure; tested over simulated file lists).
 *   auto: newest 30 · manual: newest 10 · pre-restore: newest 10 · pre-migration: newest 10 · pre-upgrade: all from the last 90 days
 *   (and always the newest one) · failed files: after 7 days.
 * Safety wins over all of the above: the newest `minVerified` (3) verified backups are never deleted, so the newest
 * verified backup always stays and a location never drops below 3 verified backups.
 */
export type BackupKind = 'auto' | 'manual' | 'pre-upgrade' | 'pre-restore' | 'pre-migration';

export interface RetentionItem {
  filename: string;
  kind: BackupKind;
  createdAt: string;
  verified: boolean;
  failed?: boolean;
}

export interface RetentionPolicy {
  keepAuto: number;
  keepManual: number;
  keepPreRestore: number;
  /** The backup taken right before a migration package is posted (1.2.9-uat); default 10. */
  keepPreMigration?: number;
  preUpgradeDays: number;
  failedDays: number;
  minVerified: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { keepAuto: 30, keepManual: 10, keepPreRestore: 10, keepPreMigration: 10, preUpgradeDays: 90, failedDays: 7, minVerified: 3 };

const DAY = 86_400_000;

/** File names to delete, oldest first. */
export function planRetention(items: RetentionItem[], now: Date, policy: RetentionPolicy = DEFAULT_RETENTION): string[] {
  const t = (i: RetentionItem) => new Date(i.createdAt).getTime();
  const newestFirst = [...items].sort((a, b) => t(b) - t(a));
  const drop = new Set<string>();

  for (const i of newestFirst) if (i.failed && now.getTime() - t(i) > policy.failedDays * DAY) drop.add(i.filename);

  const good = newestFirst.filter((i) => !i.failed);
  const beyond = (kind: BackupKind, keep: number) => good.filter((i) => i.kind === kind).slice(keep).forEach((i) => drop.add(i.filename));
  beyond('auto', policy.keepAuto);
  beyond('manual', policy.keepManual);
  beyond('pre-restore', policy.keepPreRestore);
  beyond('pre-migration', policy.keepPreMigration ?? 10);
  good.filter((i) => i.kind === 'pre-upgrade').slice(1).forEach((i) => {
    if (now.getTime() - t(i) > policy.preUpgradeDays * DAY) drop.add(i.filename);
  });

  for (const v of good.filter((i) => i.verified).slice(0, policy.minVerified)) drop.delete(v.filename);
  return newestFirst.filter((i) => drop.has(i.filename)).reverse().map((i) => i.filename);
}
