/**
 * Durable idempotency for money-creating saves (expenses, purchase bills, supplier payments, khata payments received,
 * sales returns, manual journal entries).
 *
 * A client that did not get the answer to a save repeats it with the same `Idempotency-Key` header. The key row is
 * written INSIDE the database transaction that records the entry (DatabaseService.transaction calls `claimInTransaction`
 * just before COMMIT), so the key exists exactly when the record does:
 *  - repeat after success       → the original answer is returned (status + body), `Idempotent-Replayed: true`;
 *  - repeat while the first is still running, or after a crash between commit and answer → 409, nothing new recorded;
 *  - the first attempt failed before commit → no key row, so the repeat is processed normally;
 *  - the same key with a different request → 422 (a key belongs to one save).
 * Without the header: Simple / Network refuse the save (428 CLIENT_UPDATE_REQUIRED, nothing recorded); Cloud as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getDatabaseService } from './databaseService.js';
import { readEdition } from '../config/edition.js';
import { editionHasFeature } from '../shared/editionFeatures.js';

type Store = { tenantId: string; key: string; scope: string; hash: string; userId: string | null; claimed: boolean; conflict: boolean };
const context = new AsyncLocalStorage<Store>();

export class IdempotencyConflict extends Error {
  constructor() {
    super('This save was already recorded by an earlier attempt with the same key.');
  }
}

/** Called by DatabaseService.transaction (PostgreSQL) just before COMMIT: records the key in the same transaction. */
export async function claimInTransaction(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }): Promise<void> {
  const s = context.getStore();
  if (!s || s.claimed) return;
  try {
    await client.query(
      `INSERT INTO idempotency_keys (tenant_id, idem_key, scope, request_hash, user_id, status) VALUES ($1, $2, $3, $4, $5, 'committed')`,
      [s.tenantId, s.key, s.scope, s.hash, s.userId]
    );
    s.claimed = true;
  } catch (e: any) {
    if (e?.code === '23505') {
      s.conflict = true;
      throw new IdempotencyConflict();
    }
    throw e;
  }
}

const KEY_RE = /^[A-Za-z0-9_\-:.]{8,128}$/;
const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as any)[k])])) : v;

/** Route middleware: honours `Idempotency-Key` for one kind of save (`scope`). */
export function idempotent(scope: string): RequestHandler {
  return async (req: Request & { tenantId?: string; userId?: string }, res: Response, next: NextFunction) => {
    const raw = req.header('idempotency-key');
    if (!raw) {
      // Simple / Network: a money-creating save without a key (a page opened before this version, or a direct call) is
      // refused before anything is recorded — it could otherwise be recorded twice on a retry. Cloud: as before.
      if (editionHasFeature(readEdition(), 'requireSaveKey')) {
        return res.status(428).json({
          error: 'Not recorded: this page is out of date. Reload it (Ctrl+Shift+R) and enter it again. Nothing was saved.',
          code: 'CLIENT_UPDATE_REQUIRED',
        });
      }
      return next();
    }
    const key = String(raw).trim();
    if (!KEY_RE.test(key)) return res.status(400).json({ error: 'Idempotency-Key must be 8–128 letters, digits or - _ : .', code: 'IDEMPOTENCY_KEY_INVALID' });
    const tenantId = String(req.tenantId ?? '');
    if (!tenantId) return next();
    const hash = createHash('sha256').update(scope + '\n' + JSON.stringify(stable(req.body ?? null))).digest('hex');
    const db = getDatabaseService();
    const existing = (await db.query(`SELECT * FROM idempotency_keys WHERE tenant_id = $1 AND idem_key = $2`, [tenantId, key]))[0] as any;
    if (existing) return answerExisting(existing, scope, hash, res, req.userId ?? null);

    const store: Store = { tenantId, key, scope, hash, userId: req.userId ?? null, claimed: false, conflict: false };
    const json = res.json.bind(res);
    let finishing = false;
    res.json = ((body: unknown) => {
      if (finishing) return json(body);
      finishing = true;
      void (async () => {
        try {
          if (store.conflict) {
            // A parallel attempt with this key committed first: answer with its result, never a second record.
            const row = (await db.query(`SELECT * FROM idempotency_keys WHERE tenant_id = $1 AND idem_key = $2`, [tenantId, key]))[0] as any;
            if (row) return answerExisting(row, scope, hash, res, req.userId ?? null);
            res.status(409);
            return json({ error: 'This save was already recorded by an earlier attempt.', code: 'IDEMPOTENT_IN_PROGRESS' });
          }
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          if (ok && store.claimed) {
            await db.query(`UPDATE idempotency_keys SET status = 'completed', response_status = $3, response_body = $4::jsonb, completed_at = NOW() WHERE tenant_id = $1 AND idem_key = $2`,
              [tenantId, key, res.statusCode, JSON.stringify(body ?? null)]);
          } else if (ok && !store.claimed) {
            // The route recorded without a transaction: store the answer now (best effort).
            await db.query(
              `INSERT INTO idempotency_keys (tenant_id, idem_key, scope, request_hash, user_id, status, response_status, response_body, completed_at)
               VALUES ($1, $2, $3, $4, $5, 'completed', $6, $7::jsonb, NOW()) ON CONFLICT (tenant_id, idem_key) DO NOTHING`,
              [tenantId, key, scope, hash, store.userId, res.statusCode, JSON.stringify(body ?? null)]);
          }
        } catch (e) {
          console.error('[idempotency] could not store the answer', e);
        }
        return json(body);
      })();
      return res;
    }) as any;
    return new Promise<void>((resolve) => {
      res.once('finish', () => resolve());
      res.once('close', () => resolve());
      context.run(store, () => next());
    });
  };
}

function answerExisting(row: any, scope: string, hash: string, res: Response, actor: string | null) {
  if (row.user_id !== actor || row.scope !== scope || row.request_hash !== hash) {
    return res.status(422).json({ error: 'Not recorded: this conflicts with a different save made earlier from this page. Reload the page and enter it again. Nothing was saved.', code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  if (row.status === 'completed') {
    res.setHeader('Idempotent-Replayed', 'true');
    const body = typeof row.response_body === 'string' ? JSON.parse(row.response_body) : row.response_body;
    return res.status(row.response_status ?? 200).json(body);
  }
  return res.status(409).json({
    error: 'This save was already recorded, but its answer was not kept. Check the list before entering it again.',
    code: 'IDEMPOTENT_OUTCOME_RECORDED',
  });
}
