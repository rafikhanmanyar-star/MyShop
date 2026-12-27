/**
 * Shop Network only (owner decisions WP-05-2 and WP-05-7, 2026-09-29). Runs on every /api/shop request after the
 * device is identified (attachDevice):
 *  1. A session belongs to the PC it was signed in on: a session holding a terminal is refused from any other
 *     computer, so one terminal is never active on two PCs at the same time (SESSION_ON_OTHER_PC, 401).
 *  2. Every write that moves money is accepted only from the Main PC or an approved counter (DEVICE_NOT_APPROVED,
 *     403). Read-only screens, and back-office writes that move no money (products, users, settings…), stay available.
 * Simple and Cloud: not mounted.
 */
import type express from 'express';
import jwt from 'jsonwebtoken';

/** Money-moving writes under /api/shop: [method, path pattern]. */
export const MONEY_WRITES: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/^POST$/, /^\/sales(\/returns)?\/?$/],
  [/^POST$/, /^\/sales-returns\/?$/],
  [/^POST$/, /^\/sales\/returns\/[^/]+\/attribute-drawer$/],
  [/^POST$/, /^\/held-sales\/[^/]+\/(post|decline)$/],
  [/^(POST|PUT|DELETE)$/, /^\/khata\/(receive-payment|ledger\/[^/]+)$/],
  [/^(POST|PUT|PATCH|DELETE)$/, /^\/procurement\/(purchase-bills|supplier-payments)(\/.*)?$/],
  [/^POST$/, /^\/expenses\/?$/],
  [/^POST$/, /^\/expenses\/recurring\/process-due$/],
  [/^DELETE$/, /^\/expenses\/[^/]+$/],
  [/^(POST|PUT|DELETE)$/, /^\/accounting\/(journal-entries(\/.*)?|clear-transactions)$/],
  [/^POST$/, /^\/corrections\/?$/],
  [/^POST$/, /^\/corrections\/requests\/[^/]+\/approve$/],
  [/^POST$/, /^\/shifts\/(start|[^/]+\/close|[^/]+\/reopen)$/],
  [/^(POST|PUT|DELETE)$/, /^\/bank-accounts(\/[^/]+)?$/],
  [/^POST$/, /^\/cash\/(opening-balance|reconciliation)$/],
];

export function isMoneyWrite(method: string, path: string): boolean {
  const p = path.split('?')[0].replace(/\/+$/, '') || '/';
  return MONEY_WRITES.some(([m, re]) => m.test(method.toUpperCase()) && re.test(p));
}

export const DEVICE_NOT_APPROVED = 'This computer is not an approved counter, so it cannot record money. Use the Main computer or an approved counter, or ask the owner to approve this computer in Settings › Terminals & network.';

export function networkDeviceGuard(db: { query: (sql: string, params?: unknown[]) => Promise<any[]> }): express.RequestHandler {
  return async (req: any, res, next) => {
    try {
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (token) {
        const decoded: any = jwt.decode(token);
        if (decoded?.tenantId) {
          const s = (await db.query(
            `SELECT s.pos_terminal_id, t.name FROM user_sessions s LEFT JOIN shop_terminals t ON t.id = s.pos_terminal_id
              WHERE s.token = $1 AND s.tenant_id = $2 LIMIT 1`,
            [token, decoded.tenantId]
          ))[0];
          const held = s?.pos_terminal_id ?? null;
          if (held && (req.device?.terminalId ?? null) !== held) {
            return res.status(401).json({
              error: `You are signed in on ${s.name || 'another computer'}. Sign in again on this computer.`,
              code: 'SESSION_ON_OTHER_PC',
            });
          }
        }
      }
      // req.path is relative to the /api/shop mount.
      if (isMoneyWrite(req.method, req.path) && !req.device) {
        return res.status(403).json({ error: DEVICE_NOT_APPROVED, code: 'DEVICE_NOT_APPROVED' });
      }
      next();
    } catch (e: any) {
      console.error('[networkDeviceGuard]', e?.message || e);
      res.status(500).json({ error: 'Could not check which computer this is.' });
    }
  };
}
