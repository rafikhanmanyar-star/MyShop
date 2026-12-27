/**
 * Which shop_bank_accounts row had its running balance moved by a payment. Recorded from migration 091 on;
 * for older payments it is found from the chart account the journal credited/debited — refused when that
 * is ambiguous, because restoring the wrong account would be worse than not correcting.
 */
import { CorrectionBlocked, num, round2 } from '../types.js';

export async function resolveBalanceAccount(
  tx: any,
  tenantId: string,
  recorded: string | null | undefined,
  chartAccountId: string,
  what: string
): Promise<string | null> {
  if (recorded) return recorded;
  const rows = await tx.query(
    `SELECT id, is_active FROM shop_bank_accounts WHERE tenant_id = $1 AND chart_account_id = $2 ORDER BY name`,
    [tenantId, chartAccountId]
  );
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0].id;
  const active = rows.filter((r: any) => r.is_active !== false);
  if (active.length === 1) return active[0].id;
  throw new CorrectionBlocked({
    code: 'BANK_ACCOUNT_AMBIGUOUS',
    text: `Several cash/bank accounts share the ledger account used by ${what}, so the account whose balance moved cannot be identified. It cannot be corrected automatically.`,
  });
}

export async function bankBalance(tx: any, tenantId: string, id: string | null): Promise<{ name: string; balance: number } | null> {
  if (!id) return null;
  const r = await tx.query(`SELECT name, balance FROM shop_bank_accounts WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
  if (!r.length) return null;
  return { name: r[0].name, balance: round2(num(r[0].balance)) };
}

export async function moveBankBalance(tx: any, tenantId: string, id: string | null, delta: number): Promise<void> {
  if (!id || Math.abs(delta) < 0.005) return;
  await tx.query(
    `UPDATE shop_bank_accounts SET balance = COALESCE(balance, 0) + $1, updated_at = NOW() WHERE tenant_id = $2 AND id = $3`,
    [round2(delta), tenantId, id]
  );
}
