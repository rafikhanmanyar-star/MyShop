/**
 * Owner decision WP-21-D5 (2026-09-29): the safe is its own account, **Cash in Safe (11106)**.
 *
 * Every entry whose cash came from or went into the safe (cash source 'safe': an expense, a supplier payment, a khata
 * receipt, a refund, a held sale, a cash-moving correction…) is posted by its own service exactly as before; then
 * `routeJournalToSafe` adds to the same journal a matching pair of lines that moves each cash line of it to Cash in
 * Safe: a credit to cash (money out of the safe) gets Dr that cash account / Cr Cash in Safe; a debit to cash (money
 * into the safe) gets Dr Cash in Safe / Cr that cash account. The journal stays balanced, the drawer's cash account is
 * left as it was before the entry, and its stored balance follows (moveLinkedBankBalance). Entries made before this
 * release are not touched (historic cash stays UNKNOWN).
 *
 * After-close moves on Day Summary (drawer → safe, safe → drawer, bank deposit) post their own journals here too.
 */
import { COA } from '../constants/accountCodes.js';
import { getAccountingService } from './accountingService.js';
import { cashAccountIds } from './cashDrawer.js';

const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

export async function safeAccountId(tx: any, tenantId: string): Promise<string> {
  return getAccountingService().getOrCreateAccountByCode(tenantId, COA.CASH_IN_SAFE, 'Cash in Safe', 'Asset', tx);
}

export async function cashOnHandAccountId(tx: any, tenantId: string): Promise<string> {
  return getAccountingService().getOrCreateAccountByCode(tenantId, COA.CASH_ON_HAND, 'Cash on Hand', 'Asset', tx);
}

/** Ledger balance (debit − credit) of one chart account. */
export async function accountBalance(tx: any, tenantId: string, accountId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS b FROM ledger_entries WHERE tenant_id = $1 AND account_id = $2`,
    [tenantId, accountId]
  );
  return money(r[0]?.b);
}

/**
 * Moves the cash lines of `journalId` to Cash in Safe (see the file comment). Returns the net amount moved out of
 * (negative) or into (positive) the safe. Idempotent per journal: a journal already routed is left alone.
 */
export async function routeJournalToSafe(tx: any, tenantId: string, journalId: string): Promise<number> {
  const safe = await safeAccountId(tx, tenantId);
  const already = await tx.query(`SELECT 1 FROM ledger_entries WHERE tenant_id = $1 AND journal_entry_id = $2 AND account_id = $3 LIMIT 1`, [tenantId, journalId, safe]);
  if (already.length) return 0;
  const cash = await cashAccountIds(tx, tenantId);
  const lines = await tx.query(`SELECT account_id, debit, credit FROM ledger_entries WHERE tenant_id = $1 AND journal_entry_id = $2`, [tenantId, journalId]);
  const accounting = getAccountingService();
  let intoSafe = 0;
  for (const l of lines) {
    if (!cash.chartIds.has(String(l.account_id))) continue;
    const net = money(Number(l.debit) - Number(l.credit)); // + = cash came in, − = cash went out
    if (Math.abs(net) < 0.005) continue;
    const amt = Math.abs(net);
    const [dr, cr] = net > 0 ? [safe, l.account_id] : [l.account_id, safe];
    await tx.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)`, [tenantId, journalId, dr, amt]);
    await tx.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)`, [tenantId, journalId, cr, amt]);
    // The drawer's cash account ends as before the entry: undo the entry's move of its stored balance.
    await accounting.moveLinkedBankBalance(tenantId, String(l.account_id), -net, tx);
    intoSafe += net;
  }
  return money(intoSafe);
}

/** A two-line journal of its own (after-close moves). Returns the journal id. */
export async function postMove(
  tx: any,
  tenantId: string,
  m: { dr: string; cr: string; amount: number; reference: string; description: string; sourceModule: string; sourceId: string }
): Promise<string> {
  const j = (await tx.query(
    `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
     VALUES ($1, NOW(), $2, $3, $4, $5, 'Posted') RETURNING id`,
    [tenantId, m.reference, m.description, m.sourceModule, m.sourceId]
  ))[0].id;
  await tx.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)`, [tenantId, j, m.dr, m.amount]);
  await tx.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)`, [tenantId, j, m.cr, m.amount]);
  const accounting = getAccountingService();
  await accounting.moveLinkedBankBalance(tenantId, m.dr, m.amount, tx);
  await accounting.moveLinkedBankBalance(tenantId, m.cr, -m.amount, tx);
  return j;
}
