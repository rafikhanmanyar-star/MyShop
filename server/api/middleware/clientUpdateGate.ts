/**
 * CB-2 (tracker §5): an out-of-date staff screen cannot keep making changes (owner decisions 2026-09-27).
 *
 * The gate is about the client program, not about who is signed in. It never reads a token to decide, never
 * revokes or changes a session, and runs the same for signed-in and anonymous requests. Authentication stays with
 * the route's own middleware. The gate only classifies the caller:
 *   - "current": the staff app, which sends X-MyShop-Client "app/<version>" (at or above MYSHOP_MIN_CLIENT_VERSION);
 *   - "outdated": a browser (or the Electron desktop window) running a staff screen from before WP-17, which does
 *     not send the header, or one older than the minimum. A browser is recognised by what browsers send and
 *     programs do not: Sec-Fetch-Site or Sec-Fetch-Dest, Origin, or a "Mozilla/" user agent (Sec-Fetch-Mode alone
 *     is not a browser: Node's fetch sends it too);
 *   - "other": anything else without the header (a script, a server-side integration). It is never refused for
 *     lacking a browser-version header; its request goes on to normal authentication.
 * With MYSHOP_CLIENT_GATE=on, an outdated caller:
 *   - making any change (POST, PUT, PATCH, DELETE) under /api/shop, /api/auth (except sign-out) or /api/setup gets
 *     401 CLIENT_UPDATE_REQUIRED. 401 is the one answer every old screen routes through its API client: it signs
 *     the tab out and shows the sign-in page at once, whatever screen or action sent it (including the old bulk
 *     expense delete and the old offline queues, which keep the item and retry it later);
 *   - signing in (POST /api/auth/login) gets 426 with the instruction, which the old sign-in page shows: reload the
 *     page, or for the desktop app, reopen it to install the update;
 *   - opening an event stream under /api/shop gets 401 at once, so the old service worker can finish and the new
 *     one take over on the next reload (an open stream kept the update waiting forever).
 * Reads, sign-out, /api/health, /api/setup/status, static files, index.html and sw.js are never gated, so the old
 * screen can still show data, detect the new version and reload. Nothing is applied; each refusal of a signed-in
 * user is recorded (audit_log 'client_update_refused').
 * With MYSHOP_CLIENT_GATE=audit nothing is refused: outdated and "other" callers of those paths are recorded
 * ('client_gate_observed', at most once an hour per caller and route), to inventory the real callers before the
 * gate is switched on. The mobile, rider and platform APIs are separate clients and are not gated.
 */
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { CLIENT_HEADER } from '../../services/corrections/legacyRefusals.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { writeAudit } from '../../services/corrections/audit.js';

export const CLIENT_UPDATE_TEXT =
  'MyShop was updated while this page was open. Reload the page (Ctrl+Shift+R) to continue. Nothing was saved from this screen.';
export const DESKTOP_UPDATE_TEXT =
  'MyShop was updated. Close the MyShop app and open it again, and install the update when it is offered. Nothing was saved from this screen.';

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export type GateMode = 'off' | 'audit' | 'on';
export type ClientKind = 'current' | 'outdated' | 'other';

export function clientGateMode(env: NodeJS.ProcessEnv = process.env): GateMode {
  const v = String(env.MYSHOP_CLIENT_GATE ?? '').trim().toLowerCase();
  if (/^(1|on|true|yes)$/.test(v)) return 'on';
  if (v === 'audit') return 'audit';
  return 'off';
}
/** Kept for callers of the first version: true only when the gate refuses. */
export function clientGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return clientGateMode(env) === 'on';
}

const parse = (v: string) => v.split(/[.\-+]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
function older(version: string, min: string): boolean {
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

const header = (req: Request, name: string) => {
  const v = req.headers[name];
  return typeof v === 'string' ? v.trim() : '';
};

/** A browser or browser-based window (Electron, WebView): Sec-Fetch-Site/-Dest, Origin, or a Mozilla/ user agent. */
export function isBrowserRequest(req: Request): boolean {
  return !!(header(req, 'sec-fetch-site') || header(req, 'sec-fetch-dest') || header(req, 'origin') || /\bMozilla\//.test(header(req, 'user-agent')));
}
export function isDesktopApp(req: Request): boolean {
  return /\bElectron\//.test(header(req, 'user-agent'));
}

export function classifyClient(req: Request, env: NodeJS.ProcessEnv = process.env): ClientKind {
  const m = /^app\/(.+)$/.exec(header(req, CLIENT_HEADER));
  if (m) {
    const min = String(env.MYSHOP_MIN_CLIENT_VERSION ?? '').trim();
    return min && m[1] !== 'dev' && older(m[1], min) ? 'outdated' : 'current';
  }
  return isBrowserRequest(req) ? 'outdated' : 'other';
}

/** True when the request comes from a staff screen that must reload before it may change anything. */
export function isOutdatedClient(req: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  return classifyClient(req, env) === 'outdated';
}

export function isEventStream(req: Request): boolean {
  return req.method === 'GET' && String(req.headers.accept ?? '').includes('text/event-stream');
}

/** The signed-in user of the request, only to attribute the record; null when there is none (nothing is recorded). */
function verifiedUser(req: Request): { tenantId: string; userId: string; username: string; role: string } | null {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ') || !process.env.JWT_SECRET) return null;
  try {
    const d = jwt.verify(h.slice(7), process.env.JWT_SECRET) as any;
    return d?.tenantId ? { tenantId: String(d.tenantId), userId: String(d.userId ?? ''), username: String(d.username ?? ''), role: String(d.role ?? '') } : null;
  } catch {
    return null;
  }
}

const pathOf = (req: Request) => req.originalUrl.split('?')[0];
/** Route pattern for the audit-mode inventory: ids replaced, so one caller and route is one entry. */
const routeOf = (req: Request) => pathOf(req).replace(/\/[0-9a-f-]{16,}|\/\d+(?=\/|$)|\/[A-Za-z]+_[0-9A-Za-z_]{8,}/g, '/:id');

function callerOf(req: Request) {
  return {
    client: header(req, CLIENT_HEADER).slice(0, 80) || null,
    browser: isBrowserRequest(req),
    desktop: isDesktopApp(req),
    userAgent: header(req, 'user-agent').slice(0, 160) || null,
    origin: header(req, 'origin').slice(0, 120) || null,
  };
}

function record(req: Request, action: 'client_update_refused' | 'client_gate_observed', after: Record<string, unknown>): Promise<void> {
  const u = verifiedUser(req);
  if (!u) {
    if (action === 'client_gate_observed') console.log(`[client-gate] observed (no signed-in user) ${JSON.stringify(after)}`);
    return Promise.resolve();
  }
  return writeAudit(getDatabaseService(), u.tenantId, {
    entity: 'request',
    entityId: `${req.method} ${action === 'client_gate_observed' ? routeOf(req) : pathOf(req)}`.slice(0, 200),
    action,
    actor: u.userId ? { id: u.userId, name: u.username, role: u.role } : null,
    reason: action === 'client_update_refused' ? String(after.text ?? CLIENT_UPDATE_TEXT) : 'Recorded by MYSHOP_CLIENT_GATE=audit; nothing was refused.',
    after,
  }).catch(() => undefined);
}

const seen = new Map<string, number>();
function observe(req: Request, kind: ClientKind): void {
  const c = callerOf(req);
  const u = verifiedUser(req);
  const key = [u?.tenantId, u?.userId, kind, req.method, routeOf(req), c.client, c.userAgent, c.origin].join('|');
  const now = Date.now();
  if ((seen.get(key) ?? 0) > now - 3600_000) return;
  if (seen.size > 5000) seen.clear();
  seen.set(key, now);
  void record(req, 'client_gate_observed', { kind, method: req.method, route: routeOf(req), stream: isEventStream(req), ...c });
}

function refuse(req: Request, res: Response, status: 401 | 426, kind: string): void {
  const text = isDesktopApp(req) ? DESKTOP_UPDATE_TEXT : CLIENT_UPDATE_TEXT;
  res.setHeader('X-MyShop-Update-Required', '1');
  const send = () => res.status(status).json({ error: text, message: text, code: 'CLIENT_UPDATE_REQUIRED' });
  if (kind === 'stream') return void send();
  void record(req, 'client_update_refused', { kind, method: req.method, path: pathOf(req), text, ...callerOf(req) }).finally(send);
}

/**
 * Mounted on /api/shop, /api/auth and /api/setup, before authentication. Only changes and event streams of
 * outdated staff screens are affected; reads, sign-out and first-run status always pass.
 */
export function clientUpdateGate(req: Request, res: Response, next: NextFunction): void {
  const mode = clientGateMode();
  if (mode === 'off') return next();
  const stream = isEventStream(req) && pathOf(req).startsWith('/api/shop');
  if (!stream && !WRITE.has(req.method)) return next();
  if (/^\/api\/auth\/logout\/?$/.test(pathOf(req))) return next();
  const kind = classifyClient(req);
  if (kind === 'current') return next();
  if (mode === 'audit') {
    observe(req, kind);
    return next();
  }
  if (kind === 'other') return next();
  if (/^\/api\/auth\/login\/?$/.test(pathOf(req))) return refuse(req, res, 426, 'sign-in');
  refuse(req, res, 401, stream ? 'stream' : 'write');
}

/** @deprecated the login route is covered by clientUpdateGate on /api/auth; kept for existing mounts in tests. */
export const clientUpdateLoginGate = clientUpdateGate;
