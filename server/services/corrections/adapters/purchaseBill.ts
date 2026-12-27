/**
 * Purchase bill: reverse or edit a posted bill (plan §5.3, §R.2). Reverse posts a linked mirror bill RV-n
 * dated today; edit also posts the corrected bill <ref>-A through the procurement service's own receipt.
 */
import { getProcurementService, CreatePurchaseBillInput, PurchaseBillItemInput } from '../../procurementService.js';
import {
  AdapterContext,
  CorrectionAdapter,
  CorrectionBlocked,
  CorrectionInputError,
  CorrectionResult,
  ENTITY_LABEL,
  num,
  round2,
} from '../types.js';
import {
  accountNet,
  assertNetShape,
  correctedNumber,
  describeLines,
  journalsForSource,
  mirrorOf,
  netLinesForJournals,
  nextReversalNumber,
  postJournal,
} from '../ledger.js';
import { assertReservationsCovered, fmtQty, loadBillLineStock, lockInventoryRows, recomputeProductCost } from '../stock.js';
import { asInputError, assertCorrectable, coreAccounts, correctionMeta, notFound, supplierOpenBalance, supplierUnapplied, ymd } from './common.js';
import { applyCarry, describeConsumption, LineOutcome, recordCogsAdjustments, removeBillLine } from './purchaseBillLines.js';
import { unapplyBillAllocations, reapplyToBill } from './purchaseAllocations.js';
import { billHistory } from './history.js';

export interface EditedBill {
  billDate?: string;
  dueDate?: string | null;
  notes?: string | null;
  items: PurchaseBillItemInput[];
  subtotal: number;
  taxTotal: number;
  totalAmount: number;
  /** Re-apply the payments that were applied to the original bill (default true). */
  reapplyPayments?: boolean;
}

function parseEdited(edited: unknown): EditedBill {
  const e = edited as EditedBill;
  if (!e || !Array.isArray(e.items) || e.items.length === 0) {
    throw new CorrectionInputError('The corrected bill needs at least one line.');
  }
  return e;
}

export const purchaseBillAdapter: CorrectionAdapter = {
  entity: 'purchase_bill',
  roles: ['admin', 'accountant'],
  actions: ['reverse', 'edit'],
  history: billHistory,

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(
      `SELECT id FROM purchase_bills WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2 OR corrected_from_id = $2)`,
      [tenantId, id]
    );
    return rows.map((r: any) => r.id);
  },

  async run(ctx, id, action, edited): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const bills = await tx.query(`SELECT * FROM purchase_bills WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (bills.length === 0) throw notFound('Purchase bill');
    const bill = bills[0];
    const ref = String(bill.bill_number || '');
    preview.title = { kindLabel: ENTITY_LABEL.purchase_bill, ref, date: ymd(bill.bill_date), amount: round2(num(bill.total_amount)), status: 'posted' };
    if (!bill.is_posted) {
      throw new CorrectionBlocked({ code: 'DRAFT', text: `Bill ${ref} is a draft; edit it directly — nothing has been posted yet.` });
    }
    assertCorrectable(bill, `Bill ${ref}`);
    const ed = action === 'edit' ? parseEdited(edited) : null;
    const procurement = getProcurementService();

    const items = await tx.query(
      `SELECT pbi.*, p.name AS product_name FROM purchase_bill_items pbi
       LEFT JOIN shop_products p ON p.id = pbi.product_id AND p.tenant_id = pbi.tenant_id
       WHERE pbi.tenant_id = $1 AND pbi.purchase_bill_id = $2 ORDER BY pbi.created_at ASC, pbi.id ASC`,
      [tenantId, id]
    );
    if (items.some((i: any) => i.sign_exempt_legacy)) assertCorrectable({ sign_exempt_legacy: true }, `Bill ${ref}`);

    const batchWh = await tx.query(`SELECT id, product_id, warehouse_id FROM inventory_batches WHERE tenant_id = $1 AND purchase_bill_id = $2`, [
      tenantId,
      id,
    ]);
    await lockInventoryRows(tx, tenantId, batchWh.map((b: any) => ({ productId: b.product_id, warehouseId: b.warehouse_id })));
    const lines = await loadBillLineStock(tx, tenantId, id, ref, items);

    const acc = await coreAccounts(tx, tenantId);
    const journalIds = await journalsForSource(tx, tenantId, 'Purchases', id);
    if (journalIds.length === 0) {
      throw new CorrectionBlocked({ code: 'NO_JOURNAL', text: `No accounting entry was found for bill ${ref}. It cannot be corrected automatically.` });
    }
    const total = round2(num(bill.total_amount));
    const net = await netLinesForJournals(tx, tenantId, journalIds);
    assertNetShape(net, [{ accountId: acc.inventory, net: total }, { accountId: acc.payables, net: -total }], `bill ${ref}`);

    const meta = correctionMeta(ctx);
    const supplierBefore = await supplierOpenBalance(tx, tenantId, bill.supplier_id);
    const creditBefore = await supplierUnapplied(tx, tenantId, bill.supplier_id);
    const invBefore = await accountNet(tx, tenantId, acc.inventory);
    const apBefore = -(await accountNet(tx, tenantId, acc.payables));
    const cogsBefore = await accountNet(tx, tenantId, acc.cogs);

    // 1) Mirror bill RV-n (negative amounts, linked) and mirror lines.
    const rvNumber = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rvNumber;
    const mirror = await tx.query(
      `INSERT INTO purchase_bills (tenant_id, supplier_id, bill_number, bill_date, due_date, subtotal, tax_total, total_amount,
         paid_amount, balance_due, status, notes, is_posted, warehouse_id, created_by,
         correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
       VALUES ($1, $2, $3, $4::date, NULL, $5, $6, $7, 0, 0, 'Reversal', $8, TRUE, $9, $10,
         'reversal', $11, $12, $13, $14, $15, $16) RETURNING id`,
      [tenantId, bill.supplier_id, rvNumber, ctx.today, -num(bill.subtotal), -num(bill.tax_total), -total,
        `Reversal of bill ${ref} (${ymd(bill.bill_date)}): ${ctx.reason}`, bill.warehouse_id ?? null, meta.by,
        id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
    );
    const mirrorId = mirror[0].id as string;
    for (const it of items) {
      await tx.query(
        `INSERT INTO purchase_bill_items (tenant_id, purchase_bill_id, product_id, quantity, unit_cost, tax_amount, subtotal, expiry_date, batch_no, reverses_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [tenantId, mirrorId, it.product_id, -num(it.quantity), num(it.unit_cost), -num(it.tax_amount), -num(it.subtotal), it.expiry_date, it.batch_no, it.id]
      );
    }

    // 2) Stock: each original line out of the current batches (units already sold replaced or carried over).
    const newByProduct = new Map<string, number>();
    for (const n of ed?.items ?? []) newByProduct.set(n.productId, (newByProduct.get(n.productId) ?? 0) + num(n.quantity));
    const billBatchIds = lines.map((l) => l.batchId);
    const outcomes: LineOutcome[] = [];
    for (const line of lines) {
      const room = newByProduct.get(line.productId) ?? 0;
      const carry = ed ? Math.min(line.consumed, room) : 0;
      if (ed) newByProduct.set(line.productId, room - carry);
      outcomes.push(await removeBillLine(ctx, line, { mirrorBillId: mirrorId, billNumber: ref, rvNumber, carry, billBatchIds, editing: !!ed }));
    }

    // 3) Payments applied to the bill become supplier credit (negative allocation rows; originals kept).
    const unapplied = await unapplyBillAllocations(ctx, id, ref);

    // 4) Mark the original. Its posted values are never changed; only the open balance goes to zero.
    const finalStatus = ed ? 'corrected' : 'reversed';
    await tx.query(
      `UPDATE purchase_bills SET status = $1, paid_amount = paid_amount - $2, balance_due = 0, correction_status = $3, reversed_by_id = $4,
         correction_reason = $5, corrected_by = $6, approved_by = $7, approved_at = $8, correction_request_id = $9, updated_at = NOW()
       WHERE tenant_id = $10 AND id = $11`,
      [ed ? 'Corrected' : 'Reversed', unapplied.total, finalStatus, mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );

    // 5) Edit: the corrected bill through the procurement service's own receipt, then carried units and payments.
    let corrected: CorrectionResult['corrected'];
    let carryCogs = 0;
    if (ed) {
      const corrNo = correctedNumber(ref);
      preview.numbers.corrected = corrNo;
      const data: CreatePurchaseBillInput = {
        supplierId: bill.supplier_id,
        billNumber: corrNo,
        billDate: ed.billDate || ymd(bill.bill_date),
        dueDate: ed.dueDate ?? (bill.due_date ? ymd(bill.due_date) : undefined) ?? undefined,
        items: ed.items,
        subtotal: num(ed.subtotal),
        taxTotal: num(ed.taxTotal),
        totalAmount: num(ed.totalAmount),
        paymentStatus: 'Credit',
        notes: ed.notes ?? bill.notes ?? undefined,
        userId: ctx.actor.id,
      };
      const newId = await asInputError(async () => {
        procurement.validateForCorrection(data);
        return procurement.createPostedBillInTransaction(tx, tenantId, data, { createdBy: ctx.actor.id, correctedFromId: id });
      });
      await tx.query(`UPDATE purchase_bills SET corrected_to_id = $1 WHERE tenant_id = $2 AND id = $3`, [newId, tenantId, id]);
      const newBatches = await tx.query(
        `SELECT id, product_id, warehouse_id, cost_price, quantity_remaining FROM inventory_batches WHERE tenant_id = $1 AND purchase_bill_id = $2 ORDER BY created_at, id`,
        [tenantId, newId]
      );
      for (const out of outcomes) {
        let left = out.carried;
        for (const b of newBatches) {
          if (left <= 0) break;
          if (b.product_id !== out.line.productId || b.warehouse_id !== out.line.warehouseId || num(b.quantity_remaining) <= 0) continue;
          const take = Math.min(left, num(b.quantity_remaining));
          const d = await applyCarry(ctx, { ...out, carried: take }, {
            batchId: b.id, unitCost: num(b.cost_price), billId: newId, billNumber: corrNo, oldBillNumber: ref,
          });
          carryCogs += d;
          out.carryCogs = round2(out.carryCogs + d);
          out.segments.push({ units: take, unitDelta: num(b.cost_price) - out.line.unitCost, source: `carried to bill ${corrNo} at ${round2(num(b.cost_price))}` });
          b.quantity_remaining = num(b.quantity_remaining) - take;
          left -= take;
        }
        if (left > 0.0005) {
          throw new CorrectionBlocked({
            code: 'CARRY_WAREHOUSE',
            text: `The corrected bill would receive ${out.line.productName} into a different warehouse than ${out.line.warehouseName}, where the units already sold came from. This edit cannot be made; reverse the bill instead.`,
          });
        }
      }
      if (ed.reapplyPayments !== false) await reapplyToBill(ctx, unapplied.rows, newId, corrNo);
      corrected = { id: newId, number: corrNo };
    }

    // 6) One reversal journal: exact mirror of the bill's own entries + COGS corrections for units already sold.
    const cogsDelta = round2(outcomes.reduce((s, o) => s + o.cogsDelta, 0) + carryCogs);
    const lines2 = mirrorOf(net);
    if (Math.abs(cogsDelta) >= 0.005) {
      lines2.push(
        { accountId: acc.cogs, debit: cogsDelta > 0 ? cogsDelta : 0, credit: cogsDelta < 0 ? -cogsDelta : 0 },
        { accountId: acc.inventory, debit: cogsDelta < 0 ? -cogsDelta : 0, credit: cogsDelta > 0 ? cogsDelta : 0 }
      );
    }
    const journalId = await postJournal(tx, tenantId, {
      date: ctx.today,
      reference: rvNumber,
      description: `Reversal of purchase ${ref}${corrected ? ` (corrected as ${corrected.number})` : ''}: ${ctx.reason}`,
      module: 'Purchases',
      sourceId: mirrorId,
      lines: lines2,
      reversesJournalIds: journalIds,
    });
    preview.journalLines = await describeLines(tx, tenantId, lines2);
    await recordCogsAdjustments(ctx, outcomes, { billId: id, mirrorId, journalId });

    // 7) Reservations still covered; average cost and cost price recomputed from what remains.
    for (const o of outcomes) await assertReservationsCovered(tx, tenantId, o.line.productId, o.line.warehouseId, o.line.productName, o.line.warehouseName);
    const productIds = [...new Set([...lines.map((l) => l.productId), ...(ed?.items ?? []).map((i) => i.productId)])];
    for (const pid of productIds) {
      const it = items.find((i: any) => i.product_id === pid);
      const name = lines.find((l) => l.productId === pid)?.productName ?? 'item';
      const cc = await recomputeProductCost(tx, tenantId, pid, name, {
        avg: it?.prev_average_cost != null ? num(it.prev_average_cost) : null,
        cost: it?.prev_cost_price != null ? num(it.prev_cost_price) : null,
      });
      preview.effect({ group: 'books', label: `Average cost · ${name}`, before: cc.avgBefore, after: cc.avgAfter, unit: 'money' });
      if (cc.warning) preview.warn('COST_UNCHANGED', cc.warning);
    }

    // 8) What changes (current state before → after).
    for (const o of outcomes) {
      const after = await tx.query(`SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`, [
        tenantId, o.line.productId, o.line.warehouseId,
      ]);
      preview.effect({ group: 'stock', label: `${o.line.productName} · ${o.line.warehouseName}`, before: o.onHandBefore, after: num(after[0]?.quantity_on_hand), unit: 'qty' });
      const msg = describeConsumption(o, ref);
      if (msg) preview.warn('STOCK_ALREADY_SOLD', msg);
    }
    const taxPart = round2(total - lines.reduce((s, l) => s + l.qty * l.unitCost, 0));
    if (Math.abs(taxPart) >= 0.005) {
      preview.effect({ group: 'books', label: 'Part of the bill added to stock value but not to item cost (tax)', delta: -taxPart, unit: 'money' });
    }
    preview.effect({ group: 'money', label: 'Supplier balance (payables)', before: supplierBefore, after: await supplierOpenBalance(tx, tenantId, bill.supplier_id), unit: 'money' });
    const creditAfter = await supplierUnapplied(tx, tenantId, bill.supplier_id);
    if (Math.abs(creditAfter - creditBefore) >= 0.005) {
      preview.effect({ group: 'money', label: 'Supplier credit (payments not applied to a bill)', before: creditBefore, after: creditAfter, unit: 'money' });
    }
    preview.effect({ group: 'books', label: 'Payables (GL)', before: apBefore, after: -(await accountNet(tx, tenantId, acc.payables)), unit: 'money' });
    preview.effect({ group: 'books', label: 'Inventory value (GL)', before: invBefore, after: await accountNet(tx, tenantId, acc.inventory), unit: 'money' });
    preview.effect({ group: 'books', label: 'Cost of goods sold (GL)', before: cogsBefore, after: await accountNet(tx, tenantId, acc.cogs), unit: 'money' });
    for (const u of unapplied.rows) {
      preview.warn('PAYMENT_UNAPPLIED', `Payment ${u.reference} (${u.amount.toFixed(2)}) is no longer applied to ${ref}${
        ed && ed.reapplyPayments !== false ? ` and is applied to the corrected bill instead` : '; it stays as supplier credit'}.`);
    }
    if (!ed && lines.some((l) => l.consumed > 0)) {
      preview.effect({ group: 'links', label: `Units already sold stay sold; ${fmtQty(lines.reduce((s, l) => s + l.consumed, 0))} are re-costed from other stock` });
    }
    return { reversal: { id: mirrorId, number: rvNumber }, corrected };
  },
};

export type { AdapterContext };
