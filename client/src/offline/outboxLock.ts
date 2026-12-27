/**
 * CB-2 (owner decision on offline queues, 2026-09-27): queued offline creates are sent once, or stay visibly
 * unresolved. Every queue processor runs under an exclusive lock per queue, shared by all tabs of the app
 * (Web Locks), so two runs — two tabs, or two triggers in one tab — never read the same item and both send it.
 * A run that starts while another holds the lock waits for it, then reads the queue afresh.
 *
 * Inside the lock, an item still marked 'syncing' was left by a page that closed or reloaded while sending it
 * (or by a tab of an old version, which takes no lock). Whether the server saved it cannot be known, so a
 * financial item is not sent again: it is listed under "Changes not saved" with INTERRUPTED_TEXT until the user
 * has checked and discarded it. (Queued sales are different: the server recognises a repeated sale number.)
 * Without Web Locks (very old browsers) the lock only covers the one tab.
 */
const local = new Map<string, Promise<unknown>>();

export const INTERRUPTED_TEXT =
  'This change was being sent when the page closed or reloaded, so MyShop cannot tell whether it was saved. Check the page; if it is missing, enter it again, then discard this.';

export async function withOutboxLock<T>(queue: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : undefined;
  if (locks?.request) return locks.request(`myshop-outbox:${queue}`, { mode: 'exclusive' }, run) as Promise<T>;
  const prev = local.get(queue) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(run);
  local.set(queue, next);
  try {
    return await next;
  } finally {
    if (local.get(queue) === next) local.delete(queue);
  }
}
