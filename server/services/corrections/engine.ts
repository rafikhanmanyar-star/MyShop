/**
 * Corrections engine: preview and submit (plan §6, §9). The approval queue lives in requests.ts.
 */
import { getDatabaseService } from '../databaseService.js';
import { CorrectionAdapter, CorrectionInputError, Actor } from './types.js';
import { writeAudit } from './audit.js';
import { approvalRequired, verifyApprover } from './approvals.js';
import {
  adapterFor, assertAllowed, assertPostgres, cleanReason, CorrectionInput, execute, loadActor, pendingFor, PreviewResponse,
  requestResponse, run, SessionUser, gateOf,
} from './runner.js';

const db = () => getDatabaseService();

export async function previewCorrection(tenantId: string, user: SessionUser, input: CorrectionInput): Promise<PreviewResponse> {
  assertPostgres();
  const adapter = adapterFor(input.entity);
  const actor = await loadActor(tenantId, user.userId, user.role);
  assertAllowed(adapter, actor, input.action);
  const out = await run({
    tenantId, adapter, id: input.id, action: input.action, edited: input.edited, actor, approver: null,
    reason: String(input.reason || '').trim() || 'preview', commit: false, gate: gateOf(user), cashSource: input.cashSource ?? null,
  });
  return {
    preview: out.preview,
    previewHash: out.hash,
    blocking: out.blocked?.blocking ?? [],
    approvalRequired: await approvalRequired(tenantId, actor),
    pendingRequestId: await pendingFor(tenantId, adapter.entity, input.id),
  };
}

export async function submitCorrection(tenantId: string, user: SessionUser, input: CorrectionInput) {
  assertPostgres();
  const adapter = adapterFor(input.entity);
  const actor = await loadActor(tenantId, user.userId, user.role);
  assertAllowed(adapter, actor, input.action);
  const reason = cleanReason(input.reason);
  const key = String(input.idempotencyKey || '').trim();
  if (key.length < 8 || key.length > 128) throw new CorrectionInputError('A request key is required.', 'KEY_REQUIRED', 400);
  input.idempotencyKey = key;

  const existing = await db().query(`SELECT * FROM correction_requests WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, key]);
  if (existing.length) {
    const r = existing[0];
    if (r.entity !== adapter.entity || r.entity_id !== input.id || r.action !== input.action) {
      throw new CorrectionInputError('This request key was already used for a different correction.', 'KEY_REUSED', 409);
    }
    return requestResponse(r);
  }

  let approver: { id: string; name: string } | null = null;
  if (await approvalRequired(tenantId, actor)) {
    if (input.approver?.username) {
      approver = await verifyApprover(db(), tenantId, actor, input.approver, { entity: adapter.entity, entityId: input.id });
    } else if (input.sendForApproval) {
      return createPending(tenantId, adapter, actor, input, reason, user.terminalId ?? null, user);
    } else {
      throw new CorrectionInputError('An owner or accountant must approve this correction.', 'APPROVAL_REQUIRED', 403);
    }
  }
  return execute(tenantId, { adapter, input, actor, approver, reason, terminalId: user.terminalId ?? null, expectedHash: input.previewHash || null, gate: gateOf(user) });
}

async function createPending(tenantId: string, adapter: CorrectionAdapter, actor: Actor, input: CorrectionInput, reason: string, terminalId: string | null, user: SessionUser) {
  const out = await run({ tenantId, adapter, id: input.id, action: input.action, edited: input.edited, actor, approver: null, reason, commit: false, gate: gateOf(user), cashSource: input.cashSource ?? null });
  if (out.blocked) throw out.blocked;
  if (input.previewHash && input.previewHash !== out.hash) {
    throw Object.assign(new CorrectionInputError('What this correction does has changed since you checked it. Review it again.', 'PREVIEW_CHANGED', 409), {
      preview: out.preview, previewHash: out.hash,
    });
  }
  try {
    const ins = await db().query(
      `INSERT INTO correction_requests (tenant_id, idempotency_key, entity, entity_id, action, status, reason, payload, preview, preview_hash,
         requested_by, requested_by_name, requested_role, terminal_id, cash_source)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14::jsonb) RETURNING *`,
      [tenantId, input.idempotencyKey, adapter.entity, input.id, input.action, reason, JSON.stringify(input.edited ?? null),
        JSON.stringify(out.preview), out.hash, actor.id, actor.name, actor.role, terminalId, input.cashSource ? JSON.stringify(input.cashSource) : null]
    );
    await writeAudit(db(), tenantId, { entity: adapter.entity, entityId: input.id, action: 'correction_requested', actor, terminalId, requestId: ins[0].id, reason,
      after: { summary: `${input.action === 'edit' ? 'Edit' : 'Reversal'} requested, waiting for approval` } });
    return requestResponse(ins[0]);
  } catch (e: any) {
    if (e?.code === '23505' && String(e?.constraint || '').includes('one_pending')) {
      throw new CorrectionInputError('A correction of this entry is already waiting for approval.', 'ALREADY_PENDING', 409);
    }
    if (e?.code === '23505') {
      const again = await db().query(`SELECT * FROM correction_requests WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, input.idempotencyKey]);
      if (again.length) return requestResponse(again[0]);
    }
    throw e;
  }
}

