/**
 * Expense: reverse or edit (plan §5.5). The mirror expense RV-n (negative, linked, dated today) carries the
 * mirror of the expense's own journal. createExpense takes a paid expense off its pay-from account's stored balance
 * (shop_bank_accounts, UAT F05), so the reversal puts it back; the GL is corrected by the mirror journal. The
 * original journal is kept.
 */
import { getExpenseService, CreateExpenseInput, ExpensePaymentMethod } from '../../expenseService.js';
import { CorrectionAdapter, CorrectionBlocked, CorrectionResult, ENTITY_LABEL, num, round2 } from '../types.js';
import { accountNet, correctedNumber, describeLines, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { asInputError, assertCorrectable, correctionMeta, notFound, ymd } from './common.js';
import { moveBankBalance } from './balanceAccount.js';
import { editCashRequest, putCashBack } from '../shiftAttach.js';
import { postedLine } from './history.js';

type EditedExpense = Partial<CreateExpenseInput>;

export const expenseAdapter: CorrectionAdapter = {
  entity: 'expense',
  roles: ['admin', 'accountant'],
  actions: ['reverse', 'edit'],
  history: (db, tenantId, id) => postedLine(db, tenantId, 'expenses', id, 'created_by'),

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(
      `SELECT id FROM expenses WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2 OR corrected_from_id = $2)`,
      [tenantId, id]
    );
    return rows.map((r: any) => r.id);
  },

  async run(ctx, id, action, edited): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const rows = await tx.query(`SELECT * FROM expenses WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!rows.length) throw notFound('Expense');
    const e = rows[0];
    const amount = round2(num(e.amount));
    const ref = e.reference_number || `EXP-${String(id).slice(0, 8)}`;
    preview.title = { kindLabel: ENTITY_LABEL.expense, ref, date: ymd(e.expense_date), amount, status: 'posted' };
    assertCorrectable(e, `Expense ${ref}`);
    if (!e.journal_entry_id) {
      throw new CorrectionBlocked({ code: 'NO_JOURNAL', text: `No accounting entry is linked to expense ${ref}. It cannot be corrected automatically.` });
    }
    await tx.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, e.journal_entry_id]);
    const net = await netLinesForJournals(tx, tenantId, [e.journal_entry_id]);
    const dr = net.find((l) => l.accountId === e.account_id);
    const cr = net.filter((l) => l.accountId !== e.account_id);
    if (net.length !== 2 || !dr || Math.abs(dr.net - amount) >= 0.01 || cr.length !== 1 || Math.abs(cr[0].net + amount) >= 0.01) {
      throw new CorrectionBlocked({
        code: 'JOURNAL_MISMATCH',
        text: `The accounting entry of expense ${ref} does not match the expense (it was changed or removed). It cannot be corrected automatically.`,
      });
    }
    const payFrom = cr[0];
    const expBefore = await accountNet(tx, tenantId, dr.accountId);
    const payBefore = await accountNet(tx, tenantId, payFrom.accountId);
    const meta = correctionMeta(ctx);

    const rvNumber = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rvNumber;
    const lines = mirrorOf(net);
    const mirror = await tx.query(
      `INSERT INTO expenses (tenant_id, branch_id, category_id, vendor_id, payee_name, amount, payment_account_id, expense_date,
         description, attachment_url, status, payment_method, reference_number, tax_amount, created_by, account_id,
         correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, NULL, $10, $11, $12, $13, $14, $15, 'reversal', $16, $17, $18, $19, $20, $21)
       RETURNING id`,
      [tenantId, e.branch_id, e.category_id, e.vendor_id, e.payee_name, -amount, e.payment_account_id, ctx.today,
        `Reversal of expense ${ref} (${ymd(e.expense_date)}): ${ctx.reason}`, e.status, e.payment_method, rvNumber,
        -num(e.tax_amount), meta.by, e.account_id, id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
    );
    const mirrorId = mirror[0].id as string;
    const journalId = await postJournal(tx, tenantId, {
      date: ctx.today, reference: rvNumber, description: `Reversal of expense ${ref}: ${ctx.reason}`,
      module: 'Expense', sourceId: mirrorId, lines, reversesJournalIds: [e.journal_entry_id],
    });
    await tx.query(`UPDATE expenses SET journal_entry_id = $1 WHERE tenant_id = $2 AND id = $3`, [journalId, tenantId, mirrorId]);
    if (e.payment_method !== 'OTHER' && e.cash_source !== 'safe') await moveBankBalance(tx, tenantId, e.payment_account_id, amount); // uat.30: see khataPayment
    preview.journalLines = await describeLines(tx, tenantId, lines);
    // WP-21-D7: a cash expense's cash comes back through a drawer or the safe (the drawer's expected cash follows).
    let back: Awaited<ReturnType<typeof putCashBack>> | null = null;
    if (e.payment_method !== 'OTHER') {
      back = await putCashBack(tx, tenantId, ctx, { chartAccountId: payFrom.accountId, amount, description: `Reversal ${rvNumber} of expense ${ref}`, expenseId: mirrorId, originalCashSource: e.cash_source ?? null,
        originalShiftId: (await tx.query(`SELECT shift_id FROM shift_expenses WHERE tenant_id = $1 AND expense_id = $2 AND amount > 0 LIMIT 1`, [tenantId, e.id]))[0]?.shift_id ?? null });
      if (back.cashSource) {
        await tx.query(`UPDATE expenses SET cash_source = $1, cash_note = $2 WHERE tenant_id = $3 AND id = $4`, [back.cashSource, back.note, tenantId, mirrorId]);
        preview.effect({ group: 'links', label: back.label });
      }
    }

    await tx.query(
      `UPDATE expenses SET correction_status = $1, reversed_by_id = $2, correction_reason = $3, corrected_by = $4,
         approved_by = $5, approved_at = $6, correction_request_id = $7, updated_at = NOW() WHERE tenant_id = $8 AND id = $9`,
      [action === 'edit' ? 'corrected' : 'reversed', mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );

    let corrected: CorrectionResult['corrected'];
    if (action === 'edit') {
      const ed = (edited || {}) as EditedExpense;
      const corrRef = correctedNumber(ref);
      preview.numbers.corrected = corrRef;
      const input: CreateExpenseInput = {
        expenseDate: ed.expenseDate || ymd(e.expense_date),
        categoryId: ed.categoryId ?? (ed.accountId && ed.accountId !== e.account_id ? undefined : e.category_id),
        accountId: ed.accountId || e.account_id,
        amount: num(ed.amount ?? e.amount),
        paymentMethod: (ed.paymentMethod ?? e.payment_method) as ExpensePaymentMethod,
        payeeName: ed.payeeName ?? e.payee_name ?? undefined,
        vendorId: ed.vendorId ?? e.vendor_id ?? undefined,
        description: ed.description ?? e.description ?? undefined,
        attachmentUrl: ed.attachmentUrl ?? e.attachment_url ?? undefined,
        branchId: ed.branchId ?? e.branch_id ?? undefined,
        referenceNumber: corrRef,
        taxAmount: ed.taxAmount ?? num(e.tax_amount),
        paymentAccountId: ed.paymentAccountId ?? e.payment_account_id ?? undefined,
        createdBy: ctx.actor.id,
        // The corrected expense's cash leaves the same drawer or the safe the corrector named (WP-21-D7).
        counterCash: { role: ctx.actor.role, request: editCashRequest(ctx, e.cash_source, back?.shiftId) }, // uat.30 E-1, F-1
      };
      const created = await asInputError(() => getExpenseService().createExpenseInTransaction(tx, tenantId, input, { correctedFromId: id }));
      await tx.query(`UPDATE expenses SET corrected_to_id = $1 WHERE tenant_id = $2 AND id = $3`, [created.id, tenantId, id]);
      corrected = { id: created.id, number: corrRef };
    }

    preview.effect({ group: 'books', label: `${dr.accountName} (expense)`, before: expBefore, after: await accountNet(tx, tenantId, dr.accountId), unit: 'money' });
    preview.effect({ group: 'money', label: `${payFrom.accountName} (paid from)`, before: payBefore, after: await accountNet(tx, tenantId, payFrom.accountId), unit: 'money' });
    return { reversal: { id: mirrorId, number: rvNumber }, corrected };
  },
};
