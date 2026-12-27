/**
 * Khata payment: reverse or edit (plan §5.6). A payment is the set of credit rows one receivePayment call
 * wrote (payment_group_id from migration 091; older payments: same customer, note and transaction time as
 * the row its Khata journal points to). Mirrors are debit rows of the same amounts, linked by reverses_id,
 * so balances net to zero and the invoices it settled reopen. Edit re-records through receivePaymentInTransaction.
 */
import { attachCashSource } from '../shiftAttach.js';
import { cashAccountIds } from '../../cashDrawer.js';
import { getKhataService, ReceivePaymentParams } from '../../khataService.js';
import { CorrectionAdapter, CorrectionBlocked, CorrectionInputError, CorrectionResult, ENTITY_LABEL, num, round2 } from '../types.js';
import { accountNet, describeLines, journalsForSource, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { asInputError, assertCorrectable, coreAccounts, correctionMeta, notFound, ymd } from './common.js';
import { bankBalance, moveBankBalance, resolveBalanceAccount } from './balanceAccount.js';
import { postedLine } from './history.js';

type EditedKhataPayment = Omit<ReceivePaymentParams, 'customerId'>;

/** Khata payments have no number: a short reference the cashier typed (e.g. KP-118), else KP-<id>. */
function paymentRef(note: string | null | undefined, id: string): string {
  const n = String(note ?? '').trim();
  return /^[A-Z]{1,6}-d{1,8}$/i.test(n) ? n.toUpperCase() : `KP-${String(id).replace(/-/g, '').slice(0, 6).toUpperCase()}`;
}

/** The credit rows of one payment and the id its journal is filed under. */
async function loadGroup(tx: any, tenantId: string, row: any): Promise<{ headId: string; rows: any[] }> {
  if (row.payment_group_id) {
    const rows = await tx.query(
      `SELECT * FROM khata_ledger WHERE tenant_id = $1 AND payment_group_id = $2 AND type = 'credit' AND reverses_id IS NULL
       ORDER BY created_at, id FOR UPDATE`,
      [tenantId, row.payment_group_id]
    );
    return { headId: row.payment_group_id, rows };
  }
  const siblings = await tx.query(
    `SELECT * FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2 AND type = 'credit' AND order_id IS NULL
       AND created_at = (SELECT created_at FROM khata_ledger WHERE tenant_id = $1 AND id = $3) AND note IS NOT DISTINCT FROM $4 AND reverses_id IS NULL
     ORDER BY created_at, id FOR UPDATE`,
    [tenantId, row.customer_id, row.id, row.note]
  );
  const ids = siblings.map((s: any) => s.id);
  const heads = await tx.query(
    `SELECT DISTINCT source_id FROM journal_entries WHERE tenant_id = $1 AND source_module = 'Khata' AND source_id = ANY($2::text[])
       AND reverses_journal_id IS NULL`,
    [tenantId, ids]
  );
  if (heads.length !== 1) {
    throw new CorrectionBlocked({
      code: 'PAYMENT_GROUP_UNKNOWN',
      text: 'This khata payment cannot be matched to exactly one recorded payment and its accounting entry. It cannot be corrected automatically.',
    });
  }
  return { headId: heads[0].source_id, rows: siblings };
}

async function customerBalance(tx: any, tenantId: string, customerId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS b FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`,
    [tenantId, customerId]
  );
  return round2(num(r[0]?.b));
}

export const khataPaymentAdapter: CorrectionAdapter = {
  entity: 'khata_payment',
  roles: ['admin', 'accountant', 'pos_cashier'],
  actions: ['reverse', 'edit'],
  history: (db, tenantId, id) => postedLine(db, tenantId, 'khata_ledger', id, 'created_by'),

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(
      `SELECT k.id FROM khata_ledger k WHERE k.tenant_id = $1 AND (k.id = $2 OR k.payment_group_id = $2 OR k.reverses_id = $2
         OR k.corrected_from_id = $2 OR k.reverses_id IN (SELECT id FROM khata_ledger WHERE tenant_id = $1 AND payment_group_id = $2))`,
      [tenantId, id]
    );
    return rows.map((r: any) => r.id);
  },

  async run(ctx, id, action, edited): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const found = await tx.query(`SELECT * FROM khata_ledger WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!found.length) throw notFound('Khata payment');
    const row = found[0];
    if (row.type !== 'credit') throw new CorrectionInputError('This khata row is not a payment.', 'WRONG_KIND', 400);
    if (row.order_id) {
      const ret = (await tx.query(
        `SELECT id, return_number FROM shop_sales_returns WHERE tenant_id = $1 AND original_sale_id = $2 AND 'Return ' || return_number = $3`,
        [tenantId, row.order_id, row.note]
      ))[0];
      throw new CorrectionBlocked({
        code: 'RETURN_CREDIT',
        text: ret ? `This credit was written by return ${ret.return_number}. Correct it by reversing the return.` : 'This credit was written by a sales return. Correct it by reversing that return.',
        ...(ret ? { links: [{ entity: 'sales_return' as const, id: ret.id, label: String(ret.return_number) }] } : {}),
      });
    }
    const { headId, rows } = await loadGroup(tx, tenantId, row);
    const total = round2(rows.reduce((s: number, r: any) => s + num(r.amount), 0));
    preview.title = { kindLabel: ENTITY_LABEL.khata_payment, ref: paymentRef(row.note, headId), date: ymd(row.created_at), amount: total, status: 'posted' };
    for (const r of rows) assertCorrectable(r, 'This khata payment');
    const ed = action === 'edit' ? (edited as EditedKhataPayment) : null;
    if (ed && !(num(ed.amount) > 0)) throw new CorrectionInputError('The corrected payment needs an amount above zero.');

    const acc = await coreAccounts(tx, tenantId);
    const journalIds = await journalsForSource(tx, tenantId, 'Khata', headId);
    const net = await netLinesForJournals(tx, tenantId, journalIds);
    const ar = net.find((l) => l.accountId === acc.receivables);
    const dep = net.filter((l) => l.accountId !== acc.receivables);
    if (!journalIds.length || net.length !== 2 || !ar || Math.abs(ar.net + total) >= 0.01 || dep.length !== 1 || Math.abs(dep[0].net - total) >= 0.01) {
      throw new CorrectionBlocked({
        code: 'JOURNAL_MISMATCH',
        text: 'The accounting entry of this khata payment does not match the payment rows (an older edit or delete changed them). It cannot be corrected automatically.',
      });
    }
    const deposit = dep[0];
    const balanceId = await resolveBalanceAccount(tx, tenantId, row.bank_account_id, deposit.accountId, 'this khata payment');
    const bankBefore = await bankBalance(tx, tenantId, balanceId);
    const isCashAccount = balanceId ? (await cashAccountIds(tx, tenantId)).shopIds.has(balanceId) : false;
    const source = await attachCashSource(tx, tenantId, ctx, isCashAccount ? total : 0, { attachWhenNoCash: false, original: { cashSource: row.cash_source ?? null, shiftId: row.shift_id ?? null } });
    const custBefore = await customerBalance(tx, tenantId, row.customer_id);
    const arBefore = await accountNet(tx, tenantId, acc.receivables);
    const meta = correctionMeta(ctx);

    const rvNumber = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rvNumber;
    let groupId: string | null = null;
    const mirrors: string[] = [];
    for (const r of rows) {
      const ins = await tx.query(
        `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, payment_group_id, bank_account_id, created_by,
           correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
         VALUES ($1, $2, NULL, 'debit', $3, $4, $5, $6, $7, 'reversal', $8, $9, $10, $11, $12, $13) RETURNING id`,
        [tenantId, r.customer_id, num(r.amount), `${rvNumber}: reversal of khata payment (${ymd(r.created_at)}): ${ctx.reason}`,
          groupId, balanceId, meta.by, r.id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
      );
      const mid = ins[0].id as string;
      if (source.cashSource) {
        await tx.query(`UPDATE khata_ledger SET shift_id = $1, terminal_id = $2, cash_source = $3, cash_source_note = $4 WHERE tenant_id = $5 AND id = $6`, [
          source.shiftId, source.terminalId, source.cashSource, source.note, tenantId, mid,
        ]);
      }
      if (!groupId) {
        groupId = mid;
        await tx.query(`UPDATE khata_ledger SET payment_group_id = $1 WHERE tenant_id = $2 AND id = $1`, [mid, tenantId]);
      }
      mirrors.push(mid);
      await tx.query(
        `UPDATE khata_ledger SET correction_status = $1, reversed_by_id = $2, correction_reason = $3, corrected_by = $4,
           approved_by = $5, approved_at = $6, correction_request_id = $7 WHERE tenant_id = $8 AND id = $9`,
        [ed ? 'corrected' : 'reversed', mid, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, r.id]
      );
    }
    const lines = mirrorOf(net);
    const journalId = await postJournal(tx, tenantId, {
      date: ctx.today, reference: rvNumber, description: `Reversal of khata payment: ${ctx.reason}`,
      module: 'Khata', sourceId: groupId!, lines, reversesJournalIds: journalIds,
    });
    await tx.query(`UPDATE khata_ledger SET journal_entry_id = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])`, [journalId, tenantId, mirrors]);
    preview.journalLines = await describeLines(tx, tenantId, lines);
    if (row.cash_source !== 'safe') await moveBankBalance(tx, tenantId, balanceId, -total); // uat.30: a safe entry never moved the drawer account's stored balance
    if (source.cashSource) preview.effect({ group: 'links', label: source.label });

    let corrected: CorrectionResult['corrected'];
    if (ed) {
      const newHead = await asInputError(() =>
        getKhataService().receivePaymentInTransaction(tx, tenantId, {
          ...ed, customerId: row.customer_id, userId: ctx.actor.id, userRole: ctx.actor.role,
          cashSource: source.cashSource === 'safe' ? { safe: true, note: source.note } : source.shiftId ? { shiftId: source.shiftId } : ctx.cashSource ?? null,
        }, { createdBy: ctx.actor.id, correctedFromId: headId })
      );
      await tx.query(`UPDATE khata_ledger SET corrected_to_id = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])`, [
        newHead, tenantId, rows.map((r: any) => r.id),
      ]);
      corrected = { id: newHead, number: `${paymentRef(row.note, headId)}-A` };
    }

    for (const r of rows) {
      if (!r.linked_debit_id) continue;
      const d = await tx.query(
        `SELECT k.note, s.sale_number FROM khata_ledger k LEFT JOIN shop_sales s ON s.id = k.order_id AND s.tenant_id = k.tenant_id
         WHERE k.tenant_id = $1 AND k.id = $2`,
        [tenantId, r.linked_debit_id]
      );
      const label = d[0]?.sale_number || d[0]?.note || 'an invoice';
      preview.effect({ group: 'links', label: `${label}: ${num(r.amount).toFixed(2)} of this payment no longer applied`, delta: num(r.amount), unit: 'money' });
    }
    preview.effect({ group: 'money', label: 'Customer balance', before: custBefore, after: await customerBalance(tx, tenantId, row.customer_id), unit: 'money' });
    if (bankBefore) {
      const after = await bankBalance(tx, tenantId, balanceId);
      preview.effect({ group: 'money', label: `${bankBefore.name} balance`, before: bankBefore.balance, after: after?.balance ?? null, unit: 'money' });
    }
    preview.effect({ group: 'books', label: 'Accounts receivable (GL)', before: arBefore, after: await accountNet(tx, tenantId, acc.receivables), unit: 'money' });
    return { reversal: { id: groupId!, number: rvNumber }, corrected };
  },
};
