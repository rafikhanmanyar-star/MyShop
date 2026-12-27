/**
 * Old-client safeguard (WP-17a review item 2). Screens loaded before WP-17 still call the old edit/delete
 * routes; those answer 409 USE_CORRECTIONS and change nothing. Some old screens do not show that answer (the
 * old bulk expense delete has no error handler), so each refusal is recorded in audit_log with the client it
 * came from. When that operator's tab reloads into the current version (the PWA checks for an update on load
 * and every 30 minutes), the app lists the refused changes and says the records are unchanged.
 *
 * The current client identifies itself with the X-MyShop-Client header; a refusal without it came from an
 * out-of-date screen. Nothing here turns a refusal into a success: the answer stays 409 and nothing is changed.
 */
import type { NextFunction, Request, Response } from 'express';
import { getDatabaseService } from '../databaseService.js';
import { writeAudit } from './audit.js';
import { ymd } from './adapters/common.js';

export const CLIENT_HEADER = 'x-myshop-client';
const REFUSED = 'legacy_refused';
const SEEN = 'legacy_refusal_seen';

const ACTION_LABEL: Record<string, string> = { DELETE: 'Delete', PUT: 'Edit', PATCH: 'Edit', POST: 'Change' };

/** Express middleware for /api/shop: records every 409 USE_CORRECTIONS answer (the answer itself is unchanged). */
export function legacyRefusalRecorder(req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body: any) => {
    if (res.statusCode === 409 && body && body.code === 'USE_CORRECTIONS' && body.entity && body.id) {
      const r = req as any;
      const client = typeof req.headers[CLIENT_HEADER] === 'string' ? String(req.headers[CLIENT_HEADER]).slice(0, 80) : null;
      if (r.tenantId) {
        // Answer only once the refusal is recorded, so a reload right after it always finds it.
        writeAudit(getDatabaseService(), r.tenantId, {
          entity: String(body.entity),
          entityId: String(body.id),
          action: REFUSED,
          actor: r.user ? { id: String(r.user.userId), name: String(r.user.username ?? ''), role: String(r.user.role ?? '') } : null,
          reason: String(body.error ?? ''),
          after: { method: req.method, path: req.originalUrl.split('?')[0], client, summary: `${ACTION_LABEL[req.method] ?? 'Change'} was not applied; the record is unchanged` },
        })
          .catch((e) => console.error('❌ recording a refused legacy change:', e))
          .finally(() => json(body));
        return res;
      }
    }
    return json(body);
  }) as any;
  next();
}

export interface LegacyRefusal {
  id: string;
  at: string;
  action: string;
  entity: string;
  entityId: string;
  /** Plain description of the record, e.g. "Expense · Rent · 1200.00 · 2026-09-25". */
  record: string;
  /** The same parts for the app to format: kind ("Expense"), label ("Rent"), amount, date (YYYY-MM-DD). */
  kind: string;
  label: string;
  amount: number | null;
  date: string;
  /** False when the record no longer exists (it was never deleted by the refusal; e.g. a draft removed later). */
  stillRecorded: boolean;
  status: string | null;
}

const DESCRIBE: Record<string, string> = {
  expense: `SELECT 'Expense' AS kind, COALESCE(NULLIF(e.description, ''), e.payee_name, e.reference_number, '') AS label, e.amount, e.expense_date AS d, e.correction_status AS status
            FROM expenses e WHERE e.tenant_id = $1 AND e.id = $2`,
  purchase_bill: `SELECT 'Purchase bill' AS kind, b.bill_number AS label, b.total_amount AS amount, b.bill_date AS d, b.correction_status AS status
                  FROM purchase_bills b WHERE b.tenant_id = $1 AND b.id = $2`,
  supplier_payment: `SELECT 'Supplier payment' AS kind, COALESCE(p.reference, '') AS label, p.amount, p.payment_date AS d, p.correction_status AS status
                     FROM supplier_payments p WHERE p.tenant_id = $1 AND p.id = $2`,
  khata_payment: `SELECT 'Khata payment' AS kind, COALESCE(c.name, '') AS label, k.amount, k.created_at AS d, k.correction_status AS status
                  FROM khata_ledger k LEFT JOIN contacts c ON c.id = k.customer_id AND c.tenant_id = k.tenant_id WHERE k.tenant_id = $1 AND k.id = $2`,
  khata_entry: `SELECT 'Khata entry' AS kind, COALESCE(c.name, '') AS label, k.amount, k.created_at AS d, k.correction_status AS status
                FROM khata_ledger k LEFT JOIN contacts c ON c.id = k.customer_id AND c.tenant_id = k.tenant_id WHERE k.tenant_id = $1 AND k.id = $2`,
  journal: `SELECT 'Journal entry' AS kind, COALESCE(j.reference, '') AS label,
                   (SELECT SUM(debit) FROM ledger_entries le WHERE le.tenant_id = j.tenant_id AND le.journal_entry_id = j.id) AS amount,
                   j.date AS d, NULL AS status
            FROM journal_entries j WHERE j.tenant_id = $1 AND j.id = $2`,
};

/** Refusals from out-of-date screens for this user (last 30 days) that the user has not acknowledged yet. */
export async function listLegacyRefusals(tenantId: string, userId: string): Promise<LegacyRefusal[]> {
  const db = getDatabaseService();
  const rows = await db.query(
    `SELECT a.id, a.created_at, a.entity, a.entity_id, a.after FROM audit_log a
     WHERE a.tenant_id = $1 AND a.action = '${REFUSED}' AND a.actor_id = $2
       AND a.created_at >= NOW() - INTERVAL '30 days'
       AND (a.after->>'client') IS NULL
       AND NOT EXISTS (SELECT 1 FROM audit_log s WHERE s.tenant_id = a.tenant_id AND s.action = '${SEEN}' AND s.request_id = a.id)
     ORDER BY a.created_at ASC, a.id ASC
     LIMIT 200`,
    [tenantId, userId]
  );
  const out: LegacyRefusal[] = [];
  for (const r of rows as any[]) {
    const after = typeof r.after === 'string' ? JSON.parse(r.after) : r.after ?? {};
    const sql = DESCRIBE[r.entity];
    const d = sql ? (await db.query(sql, [tenantId, r.entity_id]))[0] : undefined;
    const parts = d ? [d.kind, d.label, d.amount != null ? Number(d.amount).toFixed(2) : '', ymd(d.d)].filter(Boolean) : [r.entity];
    out.push({
      id: r.id,
      at: new Date(r.created_at).toISOString(),
      action: ACTION_LABEL[after.method] ?? 'Change',
      entity: r.entity,
      entityId: r.entity_id,
      record: parts.join(' · '),
      kind: d?.kind ?? r.entity,
      label: d?.label ?? '',
      amount: d?.amount != null ? Math.round(Number(d.amount) * 100) / 100 : null,
      date: d ? ymd(d.d) : '',
      stillRecorded: !!d,
      status: d?.status ?? null,
    });
  }
  return out;
}

/** The user has read the list: one append-only "seen" row per refusal (only the user's own refusals). */
export async function acknowledgeLegacyRefusals(tenantId: string, user: { userId: string; username?: string; role?: string }, ids: string[]): Promise<number> {
  const db = getDatabaseService();
  const own = new Set((await listLegacyRefusals(tenantId, user.userId)).map((r) => r.id));
  let n = 0;
  for (const id of ids.filter((x) => own.has(x))) {
    await writeAudit(db, tenantId, {
      entity: 'legacy_refusal',
      entityId: id,
      action: SEEN,
      actor: { id: user.userId, name: user.username ?? '', role: user.role ?? '' },
      requestId: id,
    });
    n += 1;
  }
  return n;
}
