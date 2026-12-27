/**
 * Where shop changes may wait (owner decision 2026-09-28, Option A; brief §2.3, D4).
 *  - Cloud keeps its established browser offline queue: sales (`offlineSaleQueue`) and other changes
 *    (`offlineWriteQueue`), replayed when the connection returns.
 *  - Simple and Network never keep shop changes in the browser. A save goes to the local API (Simple) or the Main PC
 *    (Network) and counts only when that server confirms it. If it cannot be reached, nothing is recorded and the
 *    screen says so. The browser's "online" flag (internet) plays no part: the local API is on this PC or the LAN.
 */
import { EDITION, hasFeature } from '../config/edition';

export const saleQueueAllowed = (): boolean => hasFeature('offlineSaleQueue');
export const writeQueueAllowed = (): boolean => hasFeature('offlineWriteQueue');
/** Pull-sync mirror (IndexedDB catalogue copy) that supports the queue. */
export const syncMirrorAllowed = (): boolean => hasFeature('offlineSaleQueue');

const isUnreachable = (e: any) =>
  !!e?.connectivity || e?.status === 0 || e?.status === 502 || e?.status === 503 || e?.status === 504 || e instanceof TypeError;

/** The server that records shop data, in the words of this edition. */
export function serverName(): string {
  return EDITION === 'network' ? 'the Main PC' : 'the MyShop service on this PC';
}

/** The request may have reached the server but its answer never came back (gateway timeout / aborted). */
const answerLost = (e: any) => e?.status === 504 || e?.name === 'AbortError' || /timed? ?out/i.test(String(e?.message ?? e?.error ?? ''));

/**
 * An error that says plainly what happened (offline editions): "Not recorded" when the server could not be reached
 * or refused it; "Not confirmed" when the answer was lost, because then the change may already be recorded.
 */
export function notRecorded(err: any): Error & { error: string; notRecorded: true; connectivity: boolean; unconfirmed: boolean; status?: number; code?: string } {
  if (err?.notRecorded) return err; // already explained
  const unreachable = isUnreachable(err);
  const lost = unreachable && answerLost(err);
  const message = err?.code === 'IDEMPOTENT_OUTCOME_RECORDED'
    ? `Recorded earlier: ${String(err?.error ?? err?.message ?? '')}`
    : err?.code === 'IDEMPOTENT_IN_PROGRESS'
      ? 'Still being recorded: wait a moment, then check the list before saving again.'
      : lost
    ? err?.safeToRepeat
      ? `Not confirmed: the answer from ${serverName()} did not arrive, so this may or may not have been recorded. Saving it again is safe: it will not be recorded twice.`
      : `Not confirmed: the answer from ${serverName()} did not arrive, so this may or may not have been recorded. Check before entering it again.`
    : unreachable
      ? `Not recorded: ${serverName()} could not be reached. Nothing was saved; try again when it is ${EDITION === 'network' ? 'reachable' : 'running'}.`
      : /^Not recorded:/.test(String(err?.error ?? err?.message ?? '')) ? String(err?.error ?? err?.message) : `Not recorded: ${String(err?.error ?? err?.message ?? 'The server refused it.')}`;
  return Object.assign(new Error(message), {
    error: message, notRecorded: true as const, connectivity: unreachable, unconfirmed: lost, status: err?.status, code: err?.code, data: err?.data,
  });
}

/** Offline editions: run the server call; any failure becomes a clear "Not recorded" error (never queued). */
export async function recordOnServer<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw notRecorded(e);
  }
}
