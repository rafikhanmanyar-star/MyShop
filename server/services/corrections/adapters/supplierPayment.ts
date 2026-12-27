/**
 * Supplier payment: reverse or edit (plan §5.4). The mirror payment RV-n un-applies every allocation (bills
 * get their open balance back), mirrors the payment's own journal and restores the cash/bank balance that
 * the payment actually moved. Edit re-records through ProcurementService.applySupplierPaymentInTransaction.
 */
import { getProcurementService, SupplierPaymentInput } from '../../procurementService.js';
import { CorrectionAdapter, CorrectionBlocked, CorrectionInputError, CorrectionResult, ENTITY_LABEL, num, round2 } from '../types.js';
import { accountNet, correctedNumber, describeLines, journalsForSource, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { asInputError, assertCorrectable, coreAccounts, correctionMeta, notFound, supplierOpenBalance, supplierUnapplied, ymd } from './common.js';
import { unapplyPaymentAllocations } from './purchaseAllocations.js';
import { bankBalance, moveBankBalance, resolveBalanceAccount } from './balanceAccount.js';
import { editCashRequest, putCashBack } from '../shiftAttach.js';
import { postedLine } from './history.js';

type EditedPayment = Omit<SupplierPaymentInput, 'supplierId'>;

export const supplierPaymentAdapter: CorrectionAdapter = {
  entity: 'supplier_payment',
  roles: ['admin', 'accountant'],
  actions: ['reverse', 'edit'],
  history: (db, tenantId, id) => postedLine(db, tenantId, 'supplier_payments', id, 'created_by'),

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(
      `SELECT id FROM supplier_payments WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2 OR corrected_from_id = $2)`,
      [tenantId, id]
    );
    return rows.map((r: any) => r.id);
  },

  async run(ctx, id, action, edited): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const rows = await tx.query(`SELECT * FROM supplier_payments WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!rows.length) throw notFound('Supplier payment');
    const p = rows[0];
    const amount = round2(num(p.amount));
    const ref = p.reference || `SP-${String(id).slice(0, 8)}`;
    preview.title = { kindLabel: ENTITY_LABEL.supplier_payment, ref, date: ymd(p.payment_date), amount, status: 'posted' };
    assertCorrectable(p, `Payment ${ref}`);
    const ed = action === 'edit' ? (edited as EditedPayment) : null;
    if (ed && !(num(ed.amount) > 0)) throw new CorrectionInputError('The corrected payment needs an amount above zero.');

    // The payment's own journal: Dr payables / Cr the cash-bank account, nothing else.
    const acc = await coreAccounts(tx, tenantId);
    const journalIds = await journalsForSource(tx, tenantId, 'Purchases', id);
    const net = await netLinesForJournals(tx, tenantId, journalIds);
    const ap = net.find((l) => l.accountId === acc.payables);
    const other = net.filter((l) => l.accountId !== acc.payables);
    if (!journalIds.length || net.length !== 2 || !ap || Math.abs(ap.net - amount) >= 0.01 || other.length !== 1 || Math.abs(other[0].net + amount) >= 0.01) {
      throw new CorrectionBlocked({
        code: 'JOURNAL_MISMATCH',
        text: `The accounting entries recorded for payment ${ref} do not match the payment (an older edit changed them). It cannot be corrected automatically.`,
      });
    }
    const paidFrom = other[0];
    // uat.30 S-3: a payment from the safe records the cash account but its journal was moved to Cash in Safe (routeJournalToSafe).
    if (p.credit_account_id && p.credit_account_id !== paidFrom.accountId && !(p.cash_source === 'safe' && paidFrom.accountCode === '11106')) {
      throw new CorrectionBlocked({ code: 'JOURNAL_MISMATCH', text: `Payment ${ref} names a different paying account than its accounting entry.` });
    }
    const balanceId = await resolveBalanceAccount(tx, tenantId, p.balance_account_id ?? p.bank_account_id, paidFrom.accountId, `payment ${ref}`);
    const bankBefore = await bankBalance(tx, tenantId, balanceId);
    const supplierBefore = await supplierOpenBalance(tx, tenantId, p.supplier_id);
    const creditBefore = await supplierUnapplied(tx, tenantId, p.supplier_id);
    const glBefore = await accountNet(tx, tenantId, paidFrom.accountId);
    const meta = correctionMeta(ctx);

    const rvNumber = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rvNumber;
    const mirror = await tx.query(
      `INSERT INTO supplier_payments (tenant_id, supplier_id, amount, payment_method, bank_account_id, payment_date, reference, notes,
         credit_account_id, balance_account_id, created_by, correction_status, reverses_id, correction_reason, corrected_by,
         approved_by, approved_at, correction_request_id)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11, 'reversal', $12, $13, $14, $15, $16, $17) RETURNING id`,
      [tenantId, p.supplier_id, -amount, p.payment_method, p.bank_account_id, ctx.today, rvNumber,
        `Reversal of payment ${ref} (${ymd(p.payment_date)}): ${ctx.reason}`, paidFrom.accountId, balanceId, meta.by,
        id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
    );
    const mirrorId = mirror[0].id as string;

    // Each paid bill's open balance before anything changes (for "before → after").
    const billsBefore = new Map<string, { no: string; bal: number }>();
    for (const b of await tx.query(
      `SELECT DISTINCT pb.id, pb.bill_number, pb.balance_due FROM purchase_bill_payments pbp
       JOIN purchase_bills pb ON pb.id = pbp.purchase_bill_id AND pb.tenant_id = pbp.tenant_id
       WHERE pbp.tenant_id = $1 AND pbp.supplier_payment_id = $2`,
      [tenantId, id]
    )) billsBefore.set(b.id, { no: b.bill_number, bal: round2(num(b.balance_due)) });
    for (const x of ed?.allocations ?? []) {
      if (billsBefore.has(x.purchaseBillId)) continue;
      const r = await tx.query(`SELECT bill_number, balance_due FROM purchase_bills WHERE tenant_id = $1 AND id = $2`, [tenantId, x.purchaseBillId]);
      if (r.length) billsBefore.set(x.purchaseBillId, { no: r[0].bill_number, bal: round2(num(r[0].balance_due)) });
    }
    const unapplied = await unapplyPaymentAllocations(ctx, id);
    const lines = mirrorOf(net);
    await postJournal(tx, tenantId, {
      date: ctx.today, reference: rvNumber, description: `Reversal of supplier payment ${ref}: ${ctx.reason}`,
      module: 'Purchases', sourceId: mirrorId, lines, reversesJournalIds: journalIds,
    });
    preview.journalLines = await describeLines(tx, tenantId, lines);
    if (p.cash_source !== 'safe') await moveBankBalance(tx, tenantId, balanceId, amount); // uat.30: see khataPayment
    // WP-21-D7: cash paid to the supplier comes back through a drawer or the safe (the drawer's expected cash follows).
    const back = await putCashBack(tx, tenantId, ctx, { chartAccountId: paidFrom.accountId, amount, description: `Reversal ${rvNumber} of payment ${ref}`, supplierPaymentId: mirrorId, originalCashSource: p.cash_source ?? null, originalShiftId: p.shift_id ?? null });
    if (back.cashSource) {
      await tx.query(`UPDATE supplier_payments SET cash_source = $1, shift_id = $2, cash_note = $3 WHERE tenant_id = $4 AND id = $5`, [back.cashSource, back.shiftId, back.note, tenantId, mirrorId]);
      preview.effect({ group: 'links', label: back.label });
    }

    await tx.query(
      `UPDATE supplier_payments SET correction_status = $1, reversed_by_id = $2, correction_reason = $3, corrected_by = $4,
         approved_by = $5, approved_at = $6, correction_request_id = $7 WHERE tenant_id = $8 AND id = $9`,
      [ed ? 'corrected' : 'reversed', mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );

    let corrected: CorrectionResult['corrected'];
    if (ed) {
      const corrRef = correctedNumber(ref);
      preview.numbers.corrected = corrRef;
      const newId = await asInputError(() =>
        getProcurementService().applySupplierPaymentInTransaction(
          tx,
          tenantId,
          { ...ed, supplierId: p.supplier_id, reference: corrRef, paymentDate: ed.paymentDate || ymd(p.payment_date), allocations: ed.allocations || [] },
          { strict: true, createdBy: ctx.actor.id, correctedFromId: id, counterCash: { userId: ctx.actor.id, role: ctx.actor.role, request: editCashRequest(ctx, p.cash_source, back?.cashSource === 'drawer' ? back.shiftId : null) } } // uat.30 E-1, F-1
        )
      );
      await tx.query(`UPDATE supplier_payments SET corrected_to_id = $1 WHERE tenant_id = $2 AND id = $3`, [newId, tenantId, id]);
      corrected = { id: newId, number: corrRef };
    }

    const touched = new Set([...unapplied.map((a) => a.billId), ...((ed?.allocations ?? []).map((x) => x.purchaseBillId))]);
    for (const billId of touched) {
      const b = await tx.query(`SELECT bill_number, balance_due FROM purchase_bills WHERE tenant_id = $1 AND id = $2`, [tenantId, billId]);
      const was = billsBefore.get(billId);
      preview.effect({ group: 'links', label: `Bill ${b[0]?.bill_number ?? was?.no ?? ''} open balance`, before: was?.bal ?? null, after: round2(num(b[0]?.balance_due)), unit: 'money' });
    }
    preview.effect({ group: 'money', label: 'Supplier balance (payables)', before: supplierBefore, after: await supplierOpenBalance(tx, tenantId, p.supplier_id), unit: 'money' });
    const creditAfter = await supplierUnapplied(tx, tenantId, p.supplier_id);
    if (Math.abs(creditAfter - creditBefore) >= 0.005) {
      preview.effect({ group: 'money', label: 'Supplier credit (payments not applied to a bill)', before: creditBefore, after: creditAfter, unit: 'money' });
    }
    if (bankBefore) {
      const bankAfter = await bankBalance(tx, tenantId, balanceId);
      preview.effect({ group: 'money', label: `${bankBefore.name} balance`, before: bankBefore.balance, after: bankAfter?.balance ?? null, unit: 'money' });
    } else {
      preview.warn('NO_BANK_ROW', 'This payment did not move a cash/bank account balance, so none is restored; the accounting entry is reversed.');
    }
    preview.effect({ group: 'books', label: `${paidFrom.accountName} (GL)`, before: glBefore, after: await accountNet(tx, tenantId, paidFrom.accountId), unit: 'money' });
    return { reversal: { id: mirrorId, number: rvNumber }, corrected };
  },
};
