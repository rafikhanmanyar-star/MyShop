/** audit_log writes and reads (brief §6 item 6). Rows are append-only; nothing here updates or deletes. */

export interface AuditRow {
  entity: string;
  entityId: string;
  action: string;
  actor?: { id: string; name: string; role: string } | null;
  approver?: { id: string; name: string } | null;
  terminalId?: string | null;
  requestId?: string | null;
  reason?: string | null;
  before?: unknown;
  after?: unknown;
}

export async function writeAudit(db: any, tenantId: string, row: AuditRow): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (tenant_id, entity, entity_id, action, actor_id, actor_name, actor_role,
       approver_id, approver_name, terminal_id, request_id, reason, before, after, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, clock_timestamp())`,
    [
      tenantId,
      row.entity,
      row.entityId,
      row.action,
      row.actor?.id ?? null,
      row.actor?.name ?? null,
      row.actor?.role ?? null,
      row.approver?.id ?? null,
      row.approver?.name ?? null,
      row.terminalId ?? null,
      row.requestId ?? null,
      row.reason ?? null,
      row.before === undefined ? null : JSON.stringify(row.before),
      row.after === undefined ? null : JSON.stringify(row.after),
    ]
  );
}

export interface AuditEvent {
  at: string;
  action: string;
  actorName: string | null;
  approverName: string | null;
  reason: string | null;
  entity: string;
  entityId: string;
  summary: string | null;
}

export async function listAudit(db: any, tenantId: string, entity: string, ids: string[]): Promise<AuditEvent[]> {
  if (ids.length === 0) return [];
  const ph = ids.map((_, i) => `$${i + 3}`).join(', ');
  const rows = await db.query(
    `SELECT created_at, action, actor_name, approver_name, reason, entity, entity_id, after
     FROM audit_log WHERE tenant_id = $1 AND entity = $2 AND entity_id IN (${ph})
     ORDER BY created_at ASC, id ASC`,
    [tenantId, entity, ...ids]
  );
  return rows.map((r: any) => {
    const after = typeof r.after === 'string' ? safeJson(r.after) : r.after;
    return {
      at: new Date(r.created_at).toISOString(),
      action: r.action,
      actorName: r.actor_name ?? null,
      approverName: r.approver_name ?? null,
      reason: r.reason ?? null,
      entity: r.entity,
      entityId: r.entity_id,
      summary: (after && typeof after === 'object' && typeof (after as any).summary === 'string') ? (after as any).summary : null,
    };
  });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
