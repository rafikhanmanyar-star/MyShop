/**
 * Khata entry (debit): reverse only (plan §5.7). Only hand-entered debits (entry_source = 'manual', with
 * their own journal — added by WP-09) are corrected here. Sale debits are corrected through the sale (17b),
 * mobile-order debits through Order Center; both are refused with that pointer.
 */
import { CorrectionAdapter, CorrectionBlocked, CorrectionInputError, CorrectionResult, ENTITY_LABEL, num, round2 } from '../types.js';
import { accountNet, describeLines, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { assertCorrectable, coreAccounts, correctionMeta, notFound, ymd } from './common.js';
import { postedLine } from './history.js';

const bal = async (tx: any, tenantId: string, customerId: string) =>
  round2(num((await tx.query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS b FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`,
    [tenantId, customerId]
  ))[0]?.b));

export const khataEntryAdapter: CorrectionAdapter = {
  entity: 'khata_entry',
  roles: ['admin', 'accountant', 'pos_cashier'],
  actions: ['reverse'],
  history: (db, tenantId, id) => postedLine(db, tenantId, 'khata_ledger', id, 'created_by'),

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2)`, [tenantId, id]);
    return rows.map((r: any) => r.id);
  },

  async run(ctx, id): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const found = await tx.query(`SELECT * FROM khata_ledger WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!found.length) throw notFound('Khata entry');
    const e = found[0];
    if (e.type !== 'debit') throw new CorrectionInputError('This khata row is a payment, not an entry.', 'WRONG_KIND', 400);
    const amount = round2(num(e.amount));
    preview.title = { kindLabel: ENTITY_LABEL.khata_entry, ref: e.note || `KH-${String(id).slice(0, 8)}`, date: ymd(e.created_at), amount, status: 'posted' };
    if (e.order_id) {
      const sale = (await tx.query(`SELECT id, sale_number FROM shop_sales WHERE tenant_id = $1 AND id = $2`, [tenantId, e.order_id]))[0];
      throw new CorrectionBlocked({
        code: 'SALE_DEBIT',
        text: sale ? `This entry was written by khata sale ${sale.sale_number}. Correct it by reversing the sale.` : 'This entry was written by a khata sale. Correct it by reversing the sale.',
        ...(sale ? { links: [{ entity: 'sale' as const, id: sale.id, label: String(sale.sale_number) }] } : {}),
      });
    }
    if (e.entry_source !== 'manual') {
      throw new CorrectionBlocked({ code: 'ORDER_DEBIT', text: 'This entry was written by an online order. Correct the order in Order Center instead.' });
    }
    assertCorrectable(e, 'This khata entry');
    if (!e.journal_entry_id) {
      throw new CorrectionBlocked({ code: 'NO_JOURNAL', text: 'No accounting entry is linked to this khata entry. It cannot be corrected automatically.' });
    }
    const acc = await coreAccounts(tx, tenantId);
    const net = await netLinesForJournals(tx, tenantId, [e.journal_entry_id]);
    const ar = net.find((l) => l.accountId === acc.receivables);
    if (net.length !== 2 || !ar || Math.abs(ar.net - amount) >= 0.01) {
      throw new CorrectionBlocked({ code: 'JOURNAL_MISMATCH', text: 'The accounting entry of this khata entry does not match it. It cannot be corrected automatically.' });
    }
    const arBefore = await accountNet(tx, tenantId, acc.receivables);
    const custBefore = await bal(tx, tenantId, e.customer_id);
    const meta = correctionMeta(ctx);
    const rvNumber = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rvNumber;
    const ins = await tx.query(
      `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, created_by, entry_source,
         correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
       VALUES ($1, $2, NULL, 'credit', $3, $4, $5, 'manual', 'reversal', $6, $7, $8, $9, $10, $11) RETURNING id`,
      [tenantId, e.customer_id, amount, `${rvNumber}: reversal of khata entry (${ymd(e.created_at)}): ${ctx.reason}`, meta.by,
        id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
    );
    const mirrorId = ins[0].id as string;
    const lines = mirrorOf(net);
    const journalId = await postJournal(tx, tenantId, {
      date: ctx.today, reference: rvNumber, description: `Reversal of khata entry: ${ctx.reason}`,
      module: 'Khata', sourceId: mirrorId, lines, reversesJournalIds: [e.journal_entry_id],
    });
    await tx.query(`UPDATE khata_ledger SET journal_entry_id = $1 WHERE tenant_id = $2 AND id = $3`, [journalId, tenantId, mirrorId]);
    await tx.query(
      `UPDATE khata_ledger SET correction_status = 'reversed', reversed_by_id = $1, correction_reason = $2, corrected_by = $3,
         approved_by = $4, approved_at = $5, correction_request_id = $6 WHERE tenant_id = $7 AND id = $8`,
      [mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );
    preview.journalLines = await describeLines(tx, tenantId, lines);
    preview.effect({ group: 'money', label: 'Customer balance', before: custBefore, after: await bal(tx, tenantId, e.customer_id), unit: 'money' });
    preview.effect({ group: 'books', label: 'Accounts receivable (GL)', before: arBefore, after: await accountNet(tx, tenantId, acc.receivables), unit: 'money' });
    return { reversal: { id: mirrorId, number: rvNumber } };
  },
};
