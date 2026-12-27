/**
 * Idempotent money-creating saves (Simple / Network). Each logical save — an expense, a purchase bill, a supplier
 * payment, a khata payment received, a sales return, a journal entry — carries an `Idempotency-Key`. Repeating the SAME
 * save (after "Not confirmed") sends the SAME key, so the server returns the original record instead of recording it
 * again (server: services/idempotency.ts). The key is kept per save (by its content) in this browser's local storage
 * — so it survives a lost answer, a repeated click, a server restart, a reload and a reopened or recovered browser —
 * until the server confirms the save or definitely refuses it (or 7 days pass); the next save, even an identical one,
 * gets a new key.
 * Cloud sends no key: its behaviour is unchanged.
 */
import { apiClient } from './apiClient';
import { IS_STANDALONE } from '../config/edition';
import { notRecorded } from '../offline/browserQueue';

const STORE = 'myshop:idempotency:v2';
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
type Entry = { key: string; at: number };
const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as any)[k])])) : v;
function fingerprint(scope: string, payload: unknown): string {
  const text = scope + '|' + JSON.stringify(stable(payload ?? null));
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `${h1.toString(16)}${h2.toString(16)}`;
}
function read(): Record<string, Entry> {
  try {
    const m = JSON.parse(localStorage.getItem(STORE) || '{}') as Record<string, Entry>;
    const now = Date.now();
    for (const [k, v] of Object.entries(m)) if (!v || typeof v.key !== 'string' || now - Number(v.at) > KEEP_MS) delete m[k];
    return m;
  } catch { return {}; }
}
function write(m: Record<string, Entry>) {
  try { localStorage.setItem(STORE, JSON.stringify(m)); } catch { /* storage unavailable: a key per call */ }
}
const newKey = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);

/** The key of this save: the same for a repeat of the same save until it is settled. */
export function idempotencyKeyFor(scope: string, payload: unknown): string {
  const f = fingerprint(scope, payload);
  const m = read();
  if (!m[f]) { m[f] = { key: `${scope}:${newKey()}`, at: Date.now() }; write(m); }
  return m[f].key;
}
export function settleIdempotencyKey(scope: string, payload: unknown): void {
  const m = read();
  delete m[fingerprint(scope, payload)];
  write(m);
}

const uncertain = (e: any) => !!e?.connectivity || e?.status === 0 || e instanceof TypeError || [502, 503, 504].includes(Number(e?.status))
  || e?.code === 'IDEMPOTENT_IN_PROGRESS' || e?.code === 'IDEMPOTENT_OUTCOME_RECORDED';

/** POST a money-creating save with its idempotency key (offline editions); Cloud posts as before. */
export async function idempotentPost<T>(scope: string, endpoint: string, payload: unknown): Promise<T> {
  if (!IS_STANDALONE) return apiClient.post<T>(endpoint, payload);
  const key = idempotencyKeyFor(scope, payload);
  try {
    const r = await apiClient.post<T>(endpoint, payload, { headers: { 'Idempotency-Key': key } });
    settleIdempotencyKey(scope, payload);
    return r;
  } catch (e: any) {
    // Refused for good (nothing recorded): the next attempt is a new save. Unreachable / answer lost: keep the key.
    if (!uncertain(e)) settleIdempotencyKey(scope, payload);
    throw notRecorded(Object.assign(e ?? {}, { safeToRepeat: true }));
  }
}
