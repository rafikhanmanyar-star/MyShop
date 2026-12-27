/**
 * Sales return: Reverse only (WP-17b §3.2; Edit unavailable until WP-08, §R.2). Posts a linked mirror return RV-n
 * dated the shop's today. The units the return put back leave its own RET- batch; units sold since are replaced
 * from other costed stock with a COGS adjustment (17a rule), or the reversal is refused. The refund is undone the
 * way it was posted (cash/bank balance, wallet, receivables), the SALES_RETURN journal is mirrored line for line,
 * loyalty points come back, and a full return puts its sale back from Refunded to Completed. A khata sale refunded
 * in cash, bank or wallet that was also credited on khata (the double refund, fixed in 21b0a55) is refused.
 */
import { attachCashSource } from '../shiftAttach.js';
import { COA } from '../../../constants/accountCodes.js';
import { freezeClosedShiftsForSale } from '../../shiftService.js';
import { writeAudit } from '../audit.js';
import { AdapterContext, CorrectionAdapter, CorrectionBlocked, CorrectionResult, ENTITY_LABEL, num, round2 } from '../types.js';
import { accountNet, describeLines, journalsForSource, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { changeOnHand, fmtQty, insertMovement, lockInventoryRows, planReplacement, takeFromBatch } from '../stock.js';
import { assertCorrectable, coreAccounts, correctionMeta, notFound, ymd } from './common.js';
import { bankBalance, moveBankBalance } from './balanceAccount.js';
import { attachShift } from '../shiftAttach.js';
import { khataBalance } from './sale.js';
import { attributeAdjustment, CostSegment } from '../cogsAttribution.js';

const isKhataSale = (s: any) => String(s.payment_method || '').toLowerCase().includes('khata');

export const salesReturnAdapter: CorrectionAdapter = {
  entity: 'sales_return',
  roles: ['admin', 'accountant', 'pos_cashier'],
  actions: ['reverse'],

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(`SELECT id FROM shop_sales_returns WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2)`, [tenantId, id]);
    return rows.map((r: any) => r.id);
  },

  async history(db, tenantId, id) {
    const r = (await db.query(
      `SELECT r.created_at, u.name AS by_name FROM shop_sales_returns r LEFT JOIN users u ON u.id = r.created_by AND u.tenant_id = r.tenant_id
       WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantId, id]
    ))[0];
    return r ? [{ at: new Date(r.created_at).toISOString(), text: `Posted${r.by_name ? ` by ${r.by_name}` : ''}` }] : [];
  },

  async run(ctx: AdapterContext, id: string): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const found = await tx.query(`SELECT * FROM shop_sales_returns WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!found.length) throw notFound('Sales return');
    const ret = found[0];
    const ref = String(ret.return_number);
    const total = round2(num(ret.total_return_amount));
    preview.title = { kindLabel: ENTITY_LABEL.sales_return, ref, date: ymd(ret.return_date), amount: total, status: 'posted' };
    assertCorrectable(ret, `Return ${ref}`);
    if (ret.original_mobile_order_id) {
      throw new CorrectionBlocked({ code: 'ORDER_RETURN', text: `Return ${ref} is a return of an online order. Correct it from the order in Order Center.` });
    }
    const sales = await tx.query(`SELECT * FROM shop_sales WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, ret.original_sale_id]);
    const sale = sales[0];
    if (!sale) throw new CorrectionBlocked({ code: 'NO_SALE', text: `The sale of return ${ref} was not found. It cannot be corrected automatically.` });
    if (sale.correction_status) {
      throw new CorrectionBlocked({ code: 'SALE_REVERSED', text: `Sale ${sale.sale_number} has already been corrected, so its return ${ref} cannot be reversed.` });
    }
    const items = await tx.query(
      `SELECT ri.*, p.name AS product_name FROM shop_sales_return_items ri
       LEFT JOIN shop_products p ON p.id = ri.product_id AND p.tenant_id = ri.tenant_id
       WHERE ri.tenant_id = $1 AND ri.sales_return_id = $2 ORDER BY ri.created_at, ri.id`,
      [tenantId, id]
    );
    if (items.some((i: any) => i.sign_exempt_legacy)) assertCorrectable({ sign_exempt_legacy: true }, `Return ${ref}`);

    // The khata credit this return wrote, if any; a khata sale refunded other than ADJUSTMENT was refunded twice.
    const khataCredits = await tx.query(
      `SELECT * FROM khata_ledger WHERE tenant_id = $1 AND order_id = $2 AND type = 'credit' AND note = $3 AND correction_status IS NULL FOR UPDATE`,
      [tenantId, sale.id, `Return ${ref}`]
    );
    if (isKhataSale(sale) && ret.refund_method !== 'ADJUSTMENT' && khataCredits.length) {
      throw new CorrectionBlocked({
        code: 'RETURN_KHATA_MISMATCH',
        text: `Return ${ref} was recorded twice (refunded by ${String(ret.refund_method).toLowerCase()} and credited on khata). It needs a manual accounting review before it can be corrected.`,
      });
    }

    // Its SALES_RETURN journal, which must carry the return total.
    const journalIds = await journalsForSource(tx, tenantId, 'SALES_RETURN', id);
    if (!journalIds.length) throw new CorrectionBlocked({ code: 'NO_JOURNAL', text: `No accounting entry was found for return ${ref}. It cannot be corrected automatically.` });
    const net = await netLinesForJournals(tx, tenantId, journalIds);
    const returnsLine = net.find((l) => l.accountCode === COA.SALES_RETURNS && Math.abs(l.net - total) < 0.01) ?? net.find((l) => Math.abs(l.net - total) < 0.01);
    if (!returnsLine) {
      throw new CorrectionBlocked({ code: 'JOURNAL_MISMATCH', text: `The accounting entry of return ${ref} does not match the return (an older edit changed it). It cannot be corrected automatically.` });
    }

    // Which cash or bank account the refund came out of (createReturn's own choice), checked against the journal.
    let refundBank: string | null = null;
    if (ret.refund_method === 'CASH' || ret.refund_method === 'BANK') {
      const acct = ret.refund_method === 'BANK'
        ? (await tx.query(`SELECT id, chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND id = $2`, [tenantId, ret.bank_account_id]))[0]
        : (await tx.query(`SELECT id, chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND account_type = 'Cash' AND is_active = TRUE ORDER BY name LIMIT 1`, [tenantId]))[0];
      if (acct) {
        const credited = net.find((l) => l.accountId === acct.chart_account_id && Math.abs(l.net + total) < 0.01);
        if (!credited) {
          throw new CorrectionBlocked({
            code: 'BANK_ACCOUNT_AMBIGUOUS',
            text: `The cash or bank account return ${ref} was refunded from cannot be identified any more. It cannot be corrected automatically.`,
          });
        }
        refundBank = acct.id;
      }
    }

    // Nothing has changed yet: freeze any older closed shift whose live figures the sale's status belongs to.
    await freezeClosedShiftsForSale(tx, tenantId, sale.id);

    // Stock plan: the return's own RET- batches, by product, in creation order.
    const moves = await tx.query(
      `SELECT id, product_id, warehouse_id, quantity FROM shop_inventory_movements WHERE tenant_id = $1 AND reference_id = $2 AND type = 'SaleReturn' ORDER BY created_at, id`,
      [tenantId, id]
    );
    const batches = await tx.query(
      `SELECT b.*, w.name AS warehouse_name FROM inventory_batches b LEFT JOIN shop_warehouses w ON w.id = b.warehouse_id AND w.tenant_id = b.tenant_id
       WHERE b.tenant_id = $1 AND b.batch_no = $2 AND b.purchase_bill_id IS NULL ORDER BY b.created_at, b.id FOR UPDATE OF b`,
      [tenantId, `RET-${String(id).slice(0, 8)}`]
    );
    const usedB = new Set<string>();
    const usedM = new Set<string>();
    const plan: { item: any; batch: any; warehouseId: string; warehouseName: string; qty: number; remaining: number; unitCost: number }[] = [];
    for (const it of items.filter((i: any) => i.restock)) {
      const q = num(it.quantity);
      const mv = moves.find((m: any) => !usedM.has(m.id) && m.product_id === it.product_id && Math.abs(num(m.quantity) - q) < 0.0005);
      const b = batches.find((x: any) => !usedB.has(x.id) && x.product_id === it.product_id && Math.abs(num(x.quantity_received) - q) < 0.0005);
      if (!mv && !b) continue; // createReturn found no warehouse: nothing was restocked for this line
      if (!mv || !b) {
        throw new CorrectionBlocked({
          code: 'NO_BATCH',
          text: `The stock record of ${it.product_name || 'an item'} put back by return ${ref} was not found. This return cannot be corrected automatically.`,
        });
      }
      usedM.add(mv.id);
      usedB.add(b.id);
      plan.push({ item: it, batch: b, warehouseId: b.warehouse_id, warehouseName: b.warehouse_name || 'the warehouse', qty: q, remaining: num(b.quantity_remaining), unitCost: num(b.cost_price) });
    }
    await lockInventoryRows(tx, tenantId, plan.map((p) => ({ productId: p.item.product_id, warehouseId: p.warehouseId })));
    const shift = await attachCashSource(tx, tenantId, ctx, ret.refund_method === 'CASH' ? total : 0);
    const meta = correctionMeta(ctx);
    const acc = await coreAccounts(tx, tenantId);
    const glBefore = { inv: await accountNet(tx, tenantId, acc.inventory), cogs: await accountNet(tx, tenantId, acc.cogs) };
    const bankBefore = refundBank ? await bankBalance(tx, tenantId, refundBank) : null;

    // 1) Mirror return and lines.
    const rv = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rv;
    const mirror = await tx.query(
      `INSERT INTO shop_sales_returns (tenant_id, return_number, original_sale_id, customer_id, branch_id, return_date, return_type, refund_method,
         total_return_amount, notes, bank_account_id, created_by, shift_id, terminal_id,
         correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id, original_shift_id)
       VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7, $8, $9, $10, $11, $12, NULL, 'reversal', $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
      [tenantId, rv, sale.id, ret.customer_id, ret.branch_id, ret.return_type, ret.refund_method, -total,
        `Reversal of return ${ref} (${ymd(ret.return_date)}): ${ctx.reason}`, ret.bank_account_id, meta.by, shift.shiftId,
        id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, ret.shift_id ?? null]
    );
    const mirrorId = mirror[0].id as string;
    await tx.query(`UPDATE shop_sales_returns SET terminal_id = $1, cash_source = $2, cash_source_note = $3 WHERE tenant_id = $4 AND id = $5`, [
      shift.terminalId, shift.cashSource, shift.note, tenantId, mirrorId,
    ]);
    for (const it of items) {
      await tx.query(
        `INSERT INTO shop_sales_return_items (tenant_id, sales_return_id, sale_line_item_id, product_id, quantity, unit_price, total_price, reason, restock, reverses_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [tenantId, mirrorId, it.sale_line_item_id, it.product_id, -num(it.quantity), num(it.unit_price), -num(it.total_price), it.reason, it.restock, it.id]
      );
    }

    // 2) Stock out of the return's own batches; units sold since replaced from other costed stock.
    let cogsDelta = 0;
    const adjustments: { productId: string; warehouseId: string; qty: number; amount: number; batchId: string; segments: CostSegment[] }[] = [];
    const stockEffects: { label: string; before: number; after: number }[] = [];
    for (const p of plan) {
      const consumed = Math.round((p.qty - p.remaining) * 1000) / 1000;
      let replaced;
      try {
        replaced = await planReplacement(tx, tenantId, { productId: p.item.product_id, productName: p.item.product_name || 'this item', warehouseId: p.warehouseId, warehouseName: p.warehouseName }, consumed, [p.batch.id], ref);
      } catch (e) {
        if (e instanceof CorrectionBlocked && e.blocking[0]?.code === 'CONSUMED_NOT_COVERED') {
          throw new CorrectionBlocked({
            code: 'CONSUMED_NOT_COVERED',
            text: e.blocking[0].text.replace(/from bill \S+ have already been sold/, `put back by return ${ref} have since been sold`).replace('This bill cannot be reversed.', 'This return cannot be reversed.'),
          });
        }
        throw e;
      }
      await takeFromBatch(tx, tenantId, p.batch.id, p.remaining);
      if (p.remaining > 0) {
        await insertMovement(tx, tenantId, { productId: p.item.product_id, warehouseId: p.warehouseId, type: 'ReturnReversal', qty: -p.remaining, unitCost: p.unitCost, referenceId: mirrorId, userId: ctx.actor.id, reason: `${rv}: reversal of return ${ref}` });
      }
      let replacedValue = 0;
      for (const r of replaced) {
        await takeFromBatch(tx, tenantId, r.batchId, r.qty);
        replacedValue += r.qty * r.unitCost;
        await insertMovement(tx, tenantId, { productId: p.item.product_id, warehouseId: p.warehouseId, type: 'ReturnReversal', qty: -r.qty, unitCost: r.unitCost, referenceId: mirrorId, userId: ctx.actor.id, reason: `${rv}: replaces ${fmtQty(r.qty)} units of return ${ref} sold since (batch ${r.batchNo})` });
      }
      const oh = await changeOnHand(tx, tenantId, p.item.product_id, p.warehouseId, -(p.remaining + consumed), p.item.product_name || 'item');
      stockEffects.push({ label: `${p.item.product_name || 'Item'} · ${p.warehouseName}`, before: oh.before, after: oh.after });
      const d = round2(replacedValue - consumed * p.unitCost);
      if (consumed > 0) {
        preview.warn('STOCK_ALREADY_SOLD', `${fmtQty(consumed)} of ${fmtQty(p.qty)} units of ${p.item.product_name || 'this item'} put back by return ${ref} have since been sold. Their place is taken by other stock in ${p.warehouseName}${Math.abs(d) >= 0.005 ? `; cost of goods sold ${d > 0 ? 'rises' : 'falls'} by ${Math.abs(d).toFixed(2)}` : ''}.`);
      }
      if (Math.abs(d) >= 0.005) {
        cogsDelta += d;
        const segments = replaced.map((r) => ({ units: r.qty, unitDelta: r.unitCost - p.unitCost, source: `replaced from batch ${r.batchNo} at ${round2(r.unitCost)}` }));
        adjustments.push({ productId: p.item.product_id, warehouseId: p.warehouseId, qty: consumed, amount: d, batchId: p.batch.id, segments });
      }
    }
    cogsDelta = round2(cogsDelta);

    // 3) The SALES_RETURN journal mirrored, plus the COGS adjustment for units sold since.
    const lines = mirrorOf(net);
    if (Math.abs(cogsDelta) >= 0.005) {
      lines.push(
        { accountId: acc.cogs, debit: cogsDelta > 0 ? cogsDelta : 0, credit: cogsDelta < 0 ? -cogsDelta : 0 },
        { accountId: acc.inventory, debit: cogsDelta < 0 ? -cogsDelta : 0, credit: cogsDelta > 0 ? cogsDelta : 0 }
      );
    }
    const journalId = await postJournal(tx, tenantId, {
      date: ctx.today, reference: rv, description: `Reversal of return ${ref} (${ymd(ret.return_date)}): ${ctx.reason}`,
      module: 'SALES_RETURN', sourceId: mirrorId, lines, reversesJournalIds: journalIds,
    });
    preview.journalLines = await describeLines(tx, tenantId, lines);
    for (const a of adjustments) {
      const row = await tx.query(
        `INSERT INTO cogs_adjustments (tenant_id, product_id, warehouse_id, quantity, amount, source_entity, source_id, reversal_id, journal_entry_id, correction_request_id, branch_id, posted_at)
         VALUES ($1, $2, $3, $4, $5, 'sales_return', $6, $7, $8, $9, $10, clock_timestamp()) RETURNING id`,
        [tenantId, a.productId, a.warehouseId, a.qty, a.amount, id, mirrorId, journalId, ctx.requestId ?? null, ret.branch_id ?? null]
      );
      // CB-1: the returned units sold since belong to the branches of the sales that bought them from the RET- batch.
      await attributeAdjustment(tx, tenantId, { id: row[0].id, amount: a.amount }, { batches: [{ batchId: a.batchId, consumed: a.qty, segments: a.segments }] });
    }

    // 4) The refund undone as posted.
    if (refundBank) await moveBankBalance(tx, tenantId, refundBank, total);
    if (ret.refund_method === 'ADJUSTMENT' && sale.payment_method === 'Credit' && !isKhataSale(sale) && sale.customer_id) {
      await tx.query(
        `INSERT INTO customer_balance (tenant_id, customer_id, balance) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, customer_id) DO UPDATE SET balance = customer_balance.balance + $3, updated_at = NOW()`,
        [tenantId, sale.customer_id, total]
      );
    }
    const khataCustomer = khataCredits[0]?.customer_id as string | undefined;
    const khataBefore = khataCustomer ? await khataBalance(tx, tenantId, khataCustomer) : 0;
    for (const c of khataCredits) {
      const m = await tx.query(
        `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, created_by, correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
         VALUES ($1, $2, $3, 'debit', $4, $5, $6, 'reversal', $7, $8, $9, $10, $11, $12) RETURNING id`,
        [tenantId, c.customer_id, sale.id, num(c.amount), `${rv}: reversal of return ${ref}`, meta.by, c.id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
      );
      await tx.query(`UPDATE khata_ledger SET correction_status = 'reversed', reversed_by_id = $1 WHERE tenant_id = $2 AND id = $3`, [m[0].id, tenantId, c.id]);
    }
    if (khataCustomer) {
      preview.effect({ group: 'money', label: 'Customer khata balance', before: khataBefore, after: await khataBalance(tx, tenantId, khataCustomer), unit: 'money' });
    }

    // 5) Loyalty points the return took back come back.
    if (sale.loyalty_member_id && num(sale.points_earned) > 0 && num(sale.grand_total) > 0) {
      const recorded = ret.loyalty_points_reversed != null;
      const pts = recorded ? num(ret.loyalty_points_reversed) : Math.floor(num(sale.points_earned) * (total / num(sale.grand_total)));
      if (pts > 0) {
        await tx.query(
          `UPDATE shop_loyalty_members SET points_balance = points_balance + $1, lifetime_points = lifetime_points + $1, total_spend = total_spend + $2, updated_at = NOW()
           WHERE tenant_id = $3 AND id = $4`,
          [pts, total, tenantId, sale.loyalty_member_id]
        );
        if (!recorded) preview.warn('LOYALTY_RECOMPUTED', `This return is older than loyalty recording: ${pts} points are given back by the same formula the return used.`);
      }
    }

    // 6) A full return reversed puts its sale back to Completed (recorded in the audit log).
    if (ret.return_type === 'FULL' && sale.status === 'Refunded') {
      await tx.query(`UPDATE shop_sales SET status = 'Completed', updated_at = NOW() WHERE tenant_id = $1 AND id = $2`, [tenantId, sale.id]);
      await writeAudit(tx, tenantId, {
        entity: 'sale', entityId: sale.id, action: 'status_restored', actor: ctx.actor, requestId: ctx.requestId, reason: ctx.reason,
        before: { status: 'Refunded' }, after: { status: 'Completed', summary: `Back to Completed: its full return ${ref} was reversed by ${rv}` },
      });
      preview.effect({ group: 'links', label: `Sale ${sale.sale_number} goes back from Refunded to Completed` });
    }

    // 7) The original keeps its values; only its correction fields change.
    await tx.query(
      `UPDATE shop_sales_returns SET correction_status = 'reversed', reversed_by_id = $1, correction_reason = $2, corrected_by = $3, approved_by = $4,
         approved_at = $5, correction_request_id = $6 WHERE tenant_id = $7 AND id = $8`,
      [mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );

    // 8) What changes.
    for (const s of stockEffects) preview.effect({ group: 'stock', label: s.label, before: s.before, after: s.after, unit: 'qty' });
    if (refundBank) {
      const after = await bankBalance(tx, tenantId, refundBank);
      preview.effect({ group: 'money', label: `${bankBefore?.name ?? 'Account'} (the refund comes back)`, before: bankBefore?.balance ?? 0, after: after?.balance ?? 0, unit: 'money' });
    }
    preview.effect({ group: 'books', label: 'Inventory value (GL)', before: glBefore.inv, after: await accountNet(tx, tenantId, acc.inventory), unit: 'money' });
    preview.effect({ group: 'books', label: 'Cost of goods sold (GL)', before: glBefore.cogs, after: await accountNet(tx, tenantId, acc.cogs), unit: 'money' });
    preview.effect({ group: 'links', label: shift.label });
    return { reversal: { id: mirrorId, number: rv } };
  },
};
