/**
 * Who needs approval, and checking an approver who signs at the counter (plan §6, §R.6).
 * Owners and accountants act directly and never need approval. A cashier needs an owner or accountant when
 * Settings → Approvals → corrections is on. Nobody approves their own request.
 */
import bcrypt from 'bcryptjs';
import { getSettingsService } from '../settingsService.js';
import { Actor, CorrectionInputError } from './types.js';
import { writeAudit } from './audit.js';

export const APPROVER_ROLES = ['admin', 'accountant'] as const;

export async function approvalRequired(tenantId: string, actor: Actor): Promise<boolean> {
  if (actor.role !== 'pos_cashier') return false;
  const s = await getSettingsService().getShopSettings(tenantId);
  return !!s.approvals?.corrections;
}

const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 5;
const failures = new Map<string, number[]>();

function recentFailures(key: string): number[] {
  const now = Date.now();
  const list = (failures.get(key) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  failures.set(key, list);
  return list;
}

/** For tests: forget counted failures. */
export function resetApprovalFailures(): void {
  failures.clear();
}

/**
 * Check an approver's username and password (a PIN once WP-08 adds pin_hash). Returns the approver.
 * Five wrong attempts in ten minutes per cashier lock approval for ten minutes; every failure is audited.
 */
export async function verifyApprover(
  db: any,
  tenantId: string,
  actor: Actor,
  creds: { username?: string; password?: string },
  audit: { entity: string; entityId: string }
): Promise<{ id: string; name: string }> {
  const key = `${tenantId}:${actor.id}`;
  if (recentFailures(key).length >= FAIL_LIMIT) {
    throw new CorrectionInputError('Too many wrong approval attempts. Try again in 10 minutes.', 'APPROVAL_LOCKED', 429);
  }
  const username = String(creds.username || '').trim();
  const password = String(creds.password || '');
  const rows = username
    ? await db.query(
        `SELECT id, name, role, password, is_active FROM users WHERE tenant_id = $1 AND LOWER(username) = LOWER($2) LIMIT 1`,
        [tenantId, username]
      )
    : [];
  const u = rows[0];
  const ok = !!u && u.is_active !== false && !!u.password && password.length > 0 && (await bcrypt.compare(password, u.password));
  const fail = async (message: string, code: string) => {
    recentFailures(key).push(Date.now());
    await writeAudit(db, tenantId, {
      entity: audit.entity,
      entityId: audit.entityId,
      action: 'approval_failed',
      actor,
      reason: code,
    }).catch(() => {});
    return new CorrectionInputError(message, code, 403);
  };
  if (!ok) throw await fail('The approver username or password is not correct.', 'APPROVER_INVALID');
  if (!(APPROVER_ROLES as readonly string[]).includes(u.role)) {
    throw await fail('Only an owner or accountant can approve a correction.', 'APPROVER_ROLE');
  }
  if (u.id === actor.id) throw await fail('You cannot approve your own correction.', 'SELF_APPROVAL');
  failures.delete(key);
  return { id: u.id, name: u.name };
}
