import { editionRouter } from '../editionRouter.js';
/**
 * WP-17 corrections API (plan §9). Every role may call it; each entry type checks its own roles
 * (bills, supplier payments and expenses: owner/accountant; khata: also cashiers, with approval rules).
 */
import express from 'express';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { hasFeature } from '../../config/edition.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { errorBody } from '../../services/corrections/types.js';
import { previewCorrection, submitCorrection } from '../../services/corrections/engine.js';
import { approveRequest, auditTrail, listRequests, rejectRequest, requestPreview } from '../../services/corrections/requests.js';
import type { SessionUser } from '../../services/corrections/runner.js';
import { acknowledgeLegacyRefusals, listLegacyRefusals } from '../../services/corrections/legacyRefusals.js';

const router = editionRouter('shop/corrections');
const ALL = checkRole(['admin', 'accountant', 'pos_cashier']);

async function sessionUser(req: any): Promise<SessionUser> {
  const token = String(req.headers.authorization || '').replace('Bearer ', '');
  let terminalId: string | null = null;
  if (token) {
    const r = await getDatabaseService().query(
      `SELECT pos_terminal_id FROM user_sessions WHERE token = $1 AND tenant_id = $2 LIMIT 1`,
      [token, req.tenantId]
    );
    terminalId = r[0]?.pos_terminal_id ?? null;
  }
  // WP-05-7 (Shop Network): the terminal is the approved device's own (the session is bound to it by networkDeviceGuard).
  if (hasFeature('lanPairing')) terminalId = req.device?.terminalId ?? null;
  // The TCP peer of this request (never a header): the Simple sale gate checks it is loopback (WP-17b §R.5).
  return { userId: req.user.userId, role: req.user.role, terminalId, remoteAddress: req.socket?.remoteAddress ?? null };
}

function fail(res: express.Response, e: any): void {
  const status = Number(e?.statusCode) || 500;
  const body = errorBody(e);
  if (e?.preview) {
    body.preview = e.preview;
    body.previewHash = e.previewHash;
  }
  if (status >= 500) console.error('❌ corrections:', e);
  res.status(status).json(body);
}

function input(body: any) {
  return {
    entity: String(body?.entity || ''),
    id: String(body?.id || ''),
    action: body?.action === 'edit' ? ('edit' as const) : ('reverse' as const),
    edited: body?.edited,
    reason: body?.reason,
    idempotencyKey: body?.idempotencyKey,
    previewHash: body?.previewHash,
    approver: body?.approver,
    sendForApproval: body?.sendForApproval === true,
    // Where the cash of a cash-moving correction goes or comes from: { shiftId } or { safe: true, note } (UAT F12).
    cashSource: body?.cashSource && typeof body.cashSource === 'object' ? body.cashSource : null,
  };
}

router.post('/preview', ALL, async (req: any, res) => {
  try {
    res.json(await previewCorrection(req.tenantId, await sessionUser(req), input(req.body)));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/', ALL, async (req: any, res) => {
  try {
    const out = await submitCorrection(req.tenantId, await sessionUser(req), input(req.body));
    res.status(out.status === 'pending' ? 202 : 201).json(out);
  } catch (e) {
    fail(res, e);
  }
});

router.get('/requests', ALL, async (req: any, res) => {
  try {
    const scope = req.query.scope === 'waiting' ? 'waiting' : 'mine';
    res.json(await listRequests(req.tenantId, await sessionUser(req), scope));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/requests/count', ALL, async (req: any, res) => {
  try {
    const u = await sessionUser(req);
    const rows = await getDatabaseService().query(
      u.role === 'pos_cashier'
        ? `SELECT COUNT(*)::int AS n FROM correction_requests WHERE tenant_id = $1 AND status = 'pending' AND requested_by = $2`
        : `SELECT COUNT(*)::int AS n FROM correction_requests WHERE tenant_id = $1 AND status = 'pending' AND requested_by <> $2`,
      [req.tenantId, u.userId]
    );
    res.json({ waiting: Number(rows[0]?.n ?? 0), scope: u.role === 'pos_cashier' ? 'mine' : 'waiting' });
  } catch (e) {
    fail(res, e);
  }
});

router.get('/requests/:id/preview', ALL, async (req: any, res) => {
  try {
    res.json(await requestPreview(req.tenantId, await sessionUser(req), req.params.id));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/requests/:id/approve', ALL, async (req: any, res) => {
  try {
    res.json(await approveRequest(req.tenantId, await sessionUser(req), req.params.id, req.body?.confirmHash));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/requests/:id/reject', ALL, async (req: any, res) => {
  try {
    res.json(await rejectRequest(req.tenantId, await sessionUser(req), req.params.id, req.body?.reason));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/audit', ALL, async (req: any, res) => {
  try {
    res.json(await auditTrail(req.tenantId, await sessionUser(req), String(req.query.entity || ''), String(req.query.id || '')));
  } catch (e) {
    fail(res, e);
  }
});

/** Changes an out-of-date screen tried to make that were refused (this user's, not yet acknowledged). */
router.get('/legacy-refusals', ALL, async (req: any, res) => {
  try {
    res.json({ refusals: await listLegacyRefusals(req.tenantId, req.user.userId) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/legacy-refusals/ack', ALL, async (req: any, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    res.json({ acknowledged: await acknowledgeLegacyRefusals(req.tenantId, req.user, ids) });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
