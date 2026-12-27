import { editionRouter } from '../editionRouter.js';
import express from 'express';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { LanError, getLanService, type DeviceContext } from '../../services/lanService.js';

/**
 * WP-05 Shop Network (mounted only when the edition has `lanPairing`, i.e. Network).
 *   public  POST /api/lan/pair-request            a counter asks to join (10 per minute per address)
 *   public  GET  /api/lan/pair-request/:id        the counter polls; after approval it collects its device token once
 *   device  POST /api/lan/heartbeat               a registered counter reports every 20 s (online / last seen / version)
 *   device  GET  /api/lan/me                      which terminal this machine is (or 401 when not registered/revoked)
 *   owner   GET  /api/lan/pair-requests, POST …/:id/approve | …/:id/reject
 *   owner   GET  /api/lan/terminals, POST /api/lan/terminals/:id/revoke | …/:id/rename
 *   owner   GET  /api/lan/info                    this Main PC: name, LAN addresses, port, firewall rule, network profiles
 */
export const publicLanRouter = editionRouter('lan');
export const adminLanRouter = editionRouter('lan');

export const clientIp = (req: express.Request): string | null => (req.socket?.remoteAddress || null);

/** Small fixed-window limiter per address (the pairing endpoints are public on the shop LAN). */
function limit(perMinute: number): express.RequestHandler {
  const hits = new Map<string, { n: number; at: number }>();
  return (req, res, next) => {
    const ip = clientIp(req) || 'unknown';
    const now = Date.now();
    const h = hits.get(ip);
    if (!h || now - h.at > 60_000) hits.set(ip, { n: 1, at: now });
    else if (++h.n > perMinute) {
      res.status(429).json({ error: 'Too many requests. Wait a minute and try again.', code: 'RATE_LIMITED' });
      return;
    }
    if (hits.size > 5000) hits.clear();
    next();
  };
}

const fail = (res: express.Response, e: any) => {
  if (e instanceof LanError) res.status(e.status).json({ error: e.message, code: e.code });
  else {
    console.error('[lan]', e?.message || e);
    res.status(500).json({ error: 'Something went wrong on the Main computer.' });
  }
};

/** Identifies the registered machine behind a request (X-MyShop-Device-Id / X-MyShop-Device-Token). */
export const attachDevice: express.RequestHandler = async (req: any, _res, next) => {
  try {
    req.device = await getLanService().resolveDevice(req.headers['x-myshop-device-id'], req.headers['x-myshop-device-token'], clientIp(req));
  } catch {
    req.device = null;
  }
  next();
};

export const NOT_A_COUNTER = 'This computer is not registered as a counter. Ask the owner to approve it in Settings › Terminals & network.';

/** Network: the POS (shift open, checkout) runs only on a registered machine. */
export const requireRegisteredDevice: express.RequestHandler = (req: any, res, next) => {
  if (!req.device) {
    res.status(403).json({ error: NOT_A_COUNTER, code: 'DEVICE_NOT_REGISTERED' });
    return;
  }
  next();
};

publicLanRouter.post('/pair-request', limit(10), async (req, res) => {
  try {
    res.status(201).json(await getLanService().createPairRequest(req.body ?? {}, clientIp(req)));
  } catch (e) {
    fail(res, e);
  }
});

publicLanRouter.get('/pair-request/:id', limit(60), async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await getLanService().pairStatus(String(req.params.id), String(req.query.deviceId ?? '')));
  } catch (e) {
    fail(res, e);
  }
});

// WP-05-5: the owner confirms, with their password, that a counter may switch to this Main computer.
publicLanRouter.post('/confirm-main-change', limit(5), async (req, res) => {
  try {
    res.json(await getLanService().confirmMainChange(req.body ?? {}, clientIp(req)));
  } catch (e) {
    fail(res, e);
  }
});

publicLanRouter.post('/heartbeat', limit(20), attachDevice, async (req: any, res) => {
  const device: DeviceContext | null = req.device;
  if (!device) {
    res.status(401).json({ error: NOT_A_COUNTER, code: 'DEVICE_NOT_REGISTERED' });
    return;
  }
  await getLanService().heartbeat(device, clientIp(req), req.body?.appVersion).catch(() => {});
  res.json({ ok: true, terminalId: device.terminalId, terminalName: device.terminalName, kind: device.kind });
});

publicLanRouter.get('/me', attachDevice, (req: any, res) => {
  if (!req.device) {
    res.status(401).json({ error: NOT_A_COUNTER, code: 'DEVICE_NOT_REGISTERED' });
    return;
  }
  res.json({ terminalId: req.device.terminalId, terminalName: req.device.terminalName, kind: req.device.kind });
});

adminLanRouter.get('/pair-requests', checkRole(['admin']), async (req: any, res) => {
  try { res.json(await getLanService().listPairRequests(req.tenantId)); } catch (e) { fail(res, e); }
});
adminLanRouter.post('/pair-requests/:id/approve', checkRole(['admin']), async (req: any, res) => {
  try { res.json(await getLanService().approve(req.tenantId, String(req.params.id), { name: req.body?.name, decidedBy: req.userId })); } catch (e) { fail(res, e); }
});
adminLanRouter.post('/pair-requests/:id/reject', checkRole(['admin']), async (req: any, res) => {
  try { await getLanService().reject(req.tenantId, String(req.params.id), req.userId); res.json({ ok: true }); } catch (e) { fail(res, e); }
});
adminLanRouter.get('/terminals', checkRole(['admin']), async (req: any, res) => {
  try { res.json(await getLanService().listTerminals(req.tenantId)); } catch (e) { fail(res, e); }
});
adminLanRouter.post('/terminals/:id/revoke', checkRole(['admin']), async (req: any, res) => {
  try { await getLanService().revoke(req.tenantId, String(req.params.id)); res.json({ ok: true }); } catch (e) { fail(res, e); }
});
adminLanRouter.post('/terminals/:id/rename', checkRole(['admin']), async (req: any, res) => {
  try { await getLanService().rename(req.tenantId, String(req.params.id), req.body?.name); res.json({ ok: true }); } catch (e) { fail(res, e); }
});

const FIREWALL_RULE = 'MyShop POS (Network Main PC)';
const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 8000 }, (_e, out) => resolve(String(out || '')));
});
adminLanRouter.get('/info', checkRole(['admin']), async (_req, res) => {
  const addresses = Object.values(os.networkInterfaces()).flat().filter((a): a is os.NetworkInterfaceInfo => !!a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
  let firewall: 'allowed' | 'missing' | 'unknown' = 'unknown';
  let profiles: { name: string; category: string }[] = [];
  if (process.platform === 'win32') {
    const rule = await run('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE}`]);
    firewall = /LocalPort:\s*3001/i.test(rule) ? 'allowed' : rule ? 'missing' : 'unknown';
    const p = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-NetConnectionProfile | ForEach-Object { "$($_.Name)|$($_.NetworkCategory)" }']);
    profiles = p.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { const [name, category] = l.split('|'); return { name, category }; });
  }
  res.json({ hostname: os.hostname(), addresses, port: Number(process.env.PORT || 3001), firewall, profiles });
});
