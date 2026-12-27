/**
 * The approval queue (plan §R.6): owners and accountants see every waiting request with a live preview and
 * decide; a cashier sees only their own requests and their status. Nobody decides their own request.
 */
import { getDatabaseService } from '../databaseService.js';
import { CorrectionInputError } from './types.js';
import { listAudit, writeAudit } from './audit.js';
import { APPROVER_ROLES } from './approvals.js';
import { adapterFor, assertPostgres, execute, gateOf, loadActor, requestResponse, run, SessionUser } from './runner.js';
import { assertSaleGate } from './saleGate.js';

const db = () => getDatabaseService();
const isApprover = (role: string) => (APPROVER_ROLES as readonly string[]).includes(role);

async function loadRequest(tenantId: string, requestId: string) {
  const r = await db().query(`SELECT * FROM correction_requests WHERE tenant_id = $1 AND id = $2`, [tenantId, requestId]);
  if (!r.length) throw new CorrectionInputError('Request not found.', 'NOT_FOUND', 404);
  return r[0];
}

function assertDecider(user: SessionUser, req: any): void {
  if (!isApprover(user.role)) throw new CorrectionInputError('Only an owner or accountant can decide a request.', 'FORBIDDEN', 403);
  if (req.requested_by === user.userId) {
    throw new CorrectionInputError('You cannot approve or reject your own request.', 'SELF_APPROVAL', 403);
  }
  if (req.status !== 'pending') throw new CorrectionInputError('This request has already been decided.', 'REQUEST_DECIDED', 409);
}

const payloadOf = (req: any) => (typeof req.payload === 'string' ? JSON.parse(req.payload) : req.payload);
/** The drawer or safe the requester chose for a cash-moving correction (UAT F12). */
const cashSourceOf = (req: any) => (typeof req.cash_source === 'string' ? JSON.parse(req.cash_source) : req.cash_source ?? null);

/** Live preview of a waiting request, built as the requester would post it. */
export async function requestPreview(tenantId: string, user: SessionUser, requestId: string) {
  assertPostgres();
  const req = await loadRequest(tenantId, requestId);
  if (!isApprover(user.role) && req.requested_by !== user.userId) {
    throw new CorrectionInputError('Request not found.', 'NOT_FOUND', 404);
  }
  const adapter = adapterFor(req.entity);
  const requester = await loadActor(tenantId, req.requested_by, req.requested_role);
  const out = await run({
    tenantId, adapter, id: req.entity_id, action: req.action, edited: payloadOf(req), actor: requester, approver: null,
    reason: req.reason, commit: false, gate: gateOf(user), cashSource: cashSourceOf(req),
  });
  return { preview: out.preview, previewHash: out.hash, blocking: out.blocked?.blocking ?? [], changed: out.hash !== req.preview_hash };
}

export async function approveRequest(tenantId: string, user: SessionUser, requestId: string, confirmHash?: string) {
  assertPostgres();
  const req = await loadRequest(tenantId, requestId);
  assertDecider(user, req);
  const approverActor = await loadActor(tenantId, user.userId, user.role);
  const adapter = adapterFor(req.entity);
  const requester = await loadActor(tenantId, req.requested_by, req.requested_role);
  const edited = payloadOf(req);
  // The sale gate is the caller's (where the approval is made from); a refusal here never expires the request.
  await assertSaleGate(tenantId, adapter.entity, req.action, user.userId, { remoteAddress: user.remoteAddress ?? null });
  const live = await run({ tenantId, adapter, id: req.entity_id, action: req.action, edited, actor: requester, approver: null, reason: req.reason, commit: false, gate: gateOf(user), cashSource: cashSourceOf(req) });
  if (live.blocked) {
    const text = live.blocked.blocking.map((b) => b.text).join(' ');
    await db().query(
      `UPDATE correction_requests SET status = 'expired', decision_reason = $1, approver_id = $2, approver_name = $3, decided_at = NOW(), updated_at = NOW()
       WHERE tenant_id = $4 AND id = $5 AND status = 'pending'`,
      [text, approverActor.id, approverActor.name, tenantId, requestId]
    );
    await writeAudit(db(), tenantId, { entity: req.entity, entityId: req.entity_id, action: 'request_expired', actor: approverActor, requestId, reason: text });
    throw live.blocked;
  }
  if (live.hash !== req.preview_hash && confirmHash !== live.hash) {
    throw Object.assign(
      new CorrectionInputError('What this correction does has changed since it was requested. Review it again before approving.', 'PREVIEW_CHANGED', 409),
      { preview: live.preview, previewHash: live.hash }
    );
  }
  return execute(tenantId, {
    adapter,
    input: { entity: req.entity, id: req.entity_id, action: req.action, edited, idempotencyKey: req.idempotency_key, cashSource: cashSourceOf(req) },
    actor: requester,
    approver: { id: approverActor.id, name: approverActor.name },
    reason: req.reason,
    terminalId: req.terminal_id ?? null,
    expectedHash: live.hash,
    existingRequestId: requestId,
    gate: gateOf(user),
  });
}

export async function rejectRequest(tenantId: string, user: SessionUser, requestId: string, reason: unknown) {
  assertPostgres();
  const req = await loadRequest(tenantId, requestId);
  assertDecider(user, req);
  const why = String(reason ?? '').trim();
  if (why.length < 3) throw new CorrectionInputError('Say why the request is rejected.', 'REASON_REQUIRED', 400);
  const approverActor = await loadActor(tenantId, user.userId, user.role);
  const u = await db().query(
    `UPDATE correction_requests SET status = 'rejected', decision_reason = $1, approver_id = $2, approver_name = $3, decided_at = NOW(), updated_at = NOW()
     WHERE tenant_id = $4 AND id = $5 AND status = 'pending' RETURNING *`,
    [why, approverActor.id, approverActor.name, tenantId, requestId]
  );
  if (!u.length) throw new CorrectionInputError('This request has already been decided.', 'REQUEST_DECIDED', 409);
  await writeAudit(db(), tenantId, { entity: req.entity, entityId: req.entity_id, action: 'request_rejected', actor: approverActor, requestId, reason: why });
  return requestResponse(u[0]);
}

export async function listRequests(tenantId: string, user: SessionUser, scope: 'waiting' | 'mine') {
  if (scope === 'waiting' && !isApprover(user.role)) {
    throw new CorrectionInputError('Only an owner or accountant can see requests waiting for approval.', 'FORBIDDEN', 403);
  }
  const rows =
    scope === 'waiting'
      ? await db().query(
          `SELECT * FROM correction_requests WHERE tenant_id = $1 AND status = 'pending' ORDER BY created_at ASC LIMIT 200`,
          [tenantId]
        )
      : await db().query(
          `SELECT * FROM correction_requests WHERE tenant_id = $1 AND requested_by = $2 ORDER BY created_at DESC LIMIT 100`,
          [tenantId, user.userId]
        );
  return rows.map((r: any) => {
    const preview = typeof r.preview === 'string' ? JSON.parse(r.preview) : r.preview;
    const result = typeof r.result === 'string' ? JSON.parse(r.result) : r.result;
    return {
      id: r.id,
      entity: r.entity,
      entityId: r.entity_id,
      action: r.action,
      status: r.status,
      reason: r.reason,
      title: preview?.title ?? null,
      requestedBy: r.requested_by_name,
      requestedAt: new Date(r.created_at).toISOString(),
      approverName: r.approver_name ?? null,
      decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
      decisionReason: r.decision_reason ?? null,
      reversalNumber: result?.reversal?.number ?? null,
      correctedNumber: result?.corrected?.number ?? null,
    };
  });
}

/** Audit trail for an entry and the documents linked to it, plus any request waiting for approval. */
export async function auditTrail(tenantId: string, user: SessionUser, entity: string, id: string) {
  const adapter = adapterFor(entity);
  const actor = await loadActor(tenantId, user.userId, user.role);
  if (!adapter.roles.includes(actor.role)) throw new CorrectionInputError('Your role cannot see this entry.', 'FORBIDDEN', 403);
  const ids = await adapter.relatedIds(db(), tenantId, id);
  const audit = await listAudit(db(), tenantId, adapter.entity, ids.length ? ids : [id]);
  const before = adapter.history ? await adapter.history(db(), tenantId, id).catch(() => []) : [];
  const events = [
    ...before.map((h) => ({ at: h.at, action: 'history', actorName: null, approverName: null, reason: null, entity: adapter.entity, entityId: id, summary: h.text })),
    ...audit,
  ].sort((a, b) => a.at.localeCompare(b.at));
  const pending = await db().query(
    `SELECT id, requested_by_name, created_at, reason FROM correction_requests
     WHERE tenant_id = $1 AND entity = $2 AND entity_id = $3 AND status = 'pending' LIMIT 1`,
    [tenantId, adapter.entity, id]
  );
  return {
    events,
    pending: pending[0]
      ? { id: pending[0].id, requestedBy: pending[0].requested_by_name, requestedAt: new Date(pending[0].created_at).toISOString(), reason: pending[0].reason }
      : null,
  };
}
