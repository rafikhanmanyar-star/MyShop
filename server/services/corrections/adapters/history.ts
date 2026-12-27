/** "Posted by …" and "Payment … applied" lines for the audit trail (prototype `.audit`). Read-only. */
const iso = (v: unknown) => new Date(String(v)).toISOString();
const money = (v: unknown) => Math.round(Number(v) || 0).toLocaleString('en-US');

async function userName(db: any, tenantId: string, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const r = await db.query('SELECT name FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  return r[0]?.name ?? null;
}

export async function postedLine(db: any, tenantId: string, table: string, id: string, userCol: string | null) {
  const r = await db.query(`SELECT created_at${userCol ? `, ${userCol} AS by` : ''} FROM ${table} WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
  if (!r.length) return [];
  const by = await userName(db, tenantId, r[0].by);
  return [{ at: iso(r[0].created_at), text: by ? `Posted by ${by}` : 'Posted' }];
}

export async function billHistory(db: any, tenantId: string, id: string) {
  const out = await postedLine(db, tenantId, 'purchase_bills', id, 'created_by');
  const pays = await db.query(
    `SELECT pbp.created_at, pbp.amount, sp.reference, sba.name AS bank
     FROM purchase_bill_payments pbp
     JOIN supplier_payments sp ON sp.id = pbp.supplier_payment_id AND sp.tenant_id = pbp.tenant_id
     LEFT JOIN shop_bank_accounts sba ON sba.id = COALESCE(sp.balance_account_id, sp.bank_account_id) AND sba.tenant_id = sp.tenant_id
     WHERE pbp.tenant_id = $1 AND pbp.purchase_bill_id = $2 AND pbp.amount > 0 ORDER BY pbp.created_at`,
    [tenantId, id]
  );
  for (const p of pays) {
    out.push({ at: iso(p.created_at), text: `Payment of ${money(p.amount)} applied${p.reference ? ` (${p.reference}${p.bank ? `, ${p.bank}` : ''})` : p.bank ? ` (${p.bank})` : ''}` });
  }
  return out;
}
