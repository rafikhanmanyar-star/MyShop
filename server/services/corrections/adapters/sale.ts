/**
 * Sale: Reverse only (WP-17b §4; Edit unavailable until WP-08, §R.2). Posts a linked mirror sale RV-n dated the
 * shop's today, attached to this computer's open shift or posted as a separate correction (§R.1). Stock goes back
 * to the batches the sale took it from, the POS journal is mirrored line for line, tenders are undone exactly as
 * createSale applied them, and the khata debit, loyalty and budget actuals are reversed. The original keeps
 * every value; only its correction fields change.
 */
import { attachCashSource } from '../shiftAttach.js';
import { cashAccountIds } from '../../cashDrawer.js';
import { COA } from '../../../constants/accountCodes.js';
import { freezeClosedShiftsForSale } from '../../shiftService.js';
import { AdapterContext, CorrectionAdapter, CorrectionBlocked, CorrectionResult, ENTITY_LABEL, fmtDay, num, round2 } from '../types.js';
import { accountNet, describeLines, journalsForSource, mirrorOf, netLinesForJournals, nextReversalNumber, postJournal } from '../ledger.js';
import { lockInventoryRows } from '../stock.js';
import { assertCorrectable, correctionMeta, notFound, ymd } from './common.js';
import { bankBalance, moveBankBalance } from './balanceAccount.js';
import { attachShift } from '../shiftAttach.js';
import { planSaleRestock, replayTenders, restockLine } from '../saleLines.js';

const isKhataSale = (s: any) => String(s.payment_method || '').toLowerCase().includes('khata');
const fmtD = fmtDay;

/** Returns of this sale still in force (not reversed, not mirrors): they are reversed first (decision 5). */
export async function activeReturns(tx: any, tenantId: string, saleId: string) {
  return tx.query(
    `SELECT id, return_number, return_date, total_return_amount FROM shop_sales_returns
     WHERE tenant_id = $1 AND original_sale_id = $2 AND correction_status IS NULL ORDER BY return_date, created_at, id`,
    [tenantId, saleId]
  );
}

async function hasTable(tx: any, name: string): Promise<boolean> {
  const r = await tx.query(`SELECT to_regclass($1) AS t`, [name]);
  return !!r[0]?.t;
}

export const saleAdapter: CorrectionAdapter = {
  entity: 'sale',
  roles: ['admin', 'accountant', 'pos_cashier'],
  actions: ['reverse'],

  async relatedIds(db, tenantId, id) {
    const rows = await db.query(`SELECT id FROM shop_sales WHERE tenant_id = $1 AND (id = $2 OR reverses_id = $2)`, [tenantId, id]);
    return rows.map((r: any) => r.id);
  },

  async history(db, tenantId, id) {
    const r = (await db.query(
      `SELECT s.created_at, s.printed_at, s.reprint_count, u.name AS by_name FROM shop_sales s
       LEFT JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id WHERE s.tenant_id = $1 AND s.id = $2`,
      [tenantId, id]
    ))[0];
    if (!r) return [];
    const out = [{ at: new Date(r.created_at).toISOString(), text: `Posted${r.by_name ? ` by ${r.by_name}` : ''}` }];
    if (r.printed_at) out.push({ at: new Date(r.printed_at).toISOString(), text: 'Printed' });
    if (num(r.reprint_count) > 0) out.push({ at: new Date(r.printed_at || r.created_at).toISOString(), text: `Reprinted ${num(r.reprint_count)} time${num(r.reprint_count) === 1 ? '' : 's'}` });
    return out;
  },

  async run(ctx: AdapterContext, id: string): Promise<CorrectionResult> {
    const { tx, tenantId, preview } = ctx;
    const rows = await tx.query(`SELECT * FROM shop_sales WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
    if (!rows.length) throw notFound('Sale');
    const sale = rows[0];
    const ref = String(sale.sale_number);
    const total = round2(num(sale.grand_total));
    preview.title = { kindLabel: ENTITY_LABEL.sale, ref, date: ymd(sale.created_at), amount: total, status: 'posted' };
    assertCorrectable(sale, `Sale ${ref}`);

    const returns = await activeReturns(tx, tenantId, id);
    if (returns.length) {
      throw new CorrectionBlocked({
        code: 'SALE_HAS_RETURNS',
        text: `Reverse these returns first: ${returns.map((r: any) => `${r.return_number} (${fmtD(r.return_date)}, Rs ${num(r.total_return_amount).toLocaleString('en-US')})`).join(', ')}. Then this sale can be reversed.`,
        links: returns.map((r: any) => ({ entity: 'sales_return' as const, id: r.id, label: r.return_number })),
      });
    }
    if (sale.status !== 'Completed') {
      throw new CorrectionBlocked({ code: 'NOT_POSTED', text: `Sale ${ref} is ${String(sale.status).toLowerCase()}; only a completed sale can be reversed.` });
    }
    const items = await tx.query(
      `SELECT si.*, p.name AS product_name FROM shop_sale_items si
       LEFT JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
       WHERE si.tenant_id = $1 AND si.sale_id = $2 ORDER BY si.created_at, si.id`,
      [tenantId, id]
    );
    if (items.some((i: any) => i.sign_exempt_legacy)) assertCorrectable({ sign_exempt_legacy: true }, `Sale ${ref}`);
    if ((await hasTable(tx, 'voice_orders')) && (await tx.query(`SELECT 1 FROM voice_orders WHERE tenant_id = $1 AND created_invoice_id = $2 LIMIT 1`, [tenantId, id])).length) {
      throw new CorrectionBlocked({ code: 'VOICE_ORDER_LINKED', text: `Sale ${ref} was created from a voice order. Correct the linked order in Order Center.` });
    }
    const details = typeof sale.payment_details === 'string' ? JSON.parse(sale.payment_details) : sale.payment_details;
    if (!isKhataSale(sale) && Array.isArray(details) && details.some((p: any) => String(p.method || '').toLowerCase().includes('khata'))) {
      throw new CorrectionBlocked({
        code: 'SPLIT_KHATA_LEGACY',
        text: `Sale ${ref} was paid partly on khata but posted as cash, with no khata entry. It needs a manual accounting review before it can be corrected.`,
      });
    }

    // The POS journal, which must carry the sale's revenue.
    const journalIds = await journalsForSource(tx, tenantId, 'POS', id);
    if (!journalIds.length) throw new CorrectionBlocked({ code: 'NO_JOURNAL', text: `No accounting entry was found for sale ${ref}. It cannot be corrected automatically.` });
    const net = await netLinesForJournals(tx, tenantId, journalIds);
    // Revenue is the credit of the grand total (41001, or a legacy-coded sales account) — or, for a sale whose tax was
    // posted separately (WP-08-Q6), the grand total less its tax, with the tax credited to Sales Tax Payable. Sales that
    // booked their tax inside revenue (before this release) still match the first form.
    const saleTax = round2(num(sale.tax_total));
    const taxLine = net.find((l) => l.accountCode === COA.TAX_PAYABLE);
    const revenueTotal = saleTax > 0 && taxLine && Math.abs(taxLine.net + saleTax) < 0.01 ? round2(total - saleTax) : total;
    const revenue = net.find((l) => l.accountCode === COA.RETAIL_SALES && Math.abs(l.net + revenueTotal) < 0.01) ?? net.find((l) => Math.abs(l.net + revenueTotal) < 0.01);
    if (total > 0 && !revenue) {
      throw new CorrectionBlocked({ code: 'JOURNAL_MISMATCH', text: `The accounting entry of sale ${ref} does not match the sale (an older edit changed it). It cannot be corrected automatically.` });
    }

    // Nothing has changed yet: freeze any older closed shift whose live figures this sale belongs to.
    await freezeClosedShiftsForSale(tx, tenantId, id);
    const restock = await planSaleRestock(tx, tenantId, id, ref, items);
    const pairs = restock.flatMap((l) => (l.allocations.length ? l.allocations.map((a) => ({ productId: l.productId, warehouseId: a.warehouseId })) : [{ productId: l.productId, warehouseId: l.legacyWarehouseId! }]));
    await lockInventoryRows(tx, tenantId, pairs);
    const onHandBefore = new Map<string, number>();
    for (const p of pairs) {
      const k = `${p.productId}|${p.warehouseId}`;
      if (onHandBefore.has(k)) continue;
      const r = await tx.query(`SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`, [tenantId, p.productId, p.warehouseId]);
      onHandBefore.set(k, num(r[0]?.quantity_on_hand));
    }
    const tenders = await replayTenders(tx, tenantId, sale, ref);
    const cashAccounts = await cashAccountIds(tx, tenantId);
    const cashOut = tenders.bank.filter((b) => cashAccounts.shopIds.has(b.bankId)).reduce((a, b) => a + b.amount, 0);
    const shift = await attachCashSource(tx, tenantId, ctx, cashOut);
    const meta = correctionMeta(ctx);
    const cogsAcc = net.find((l) => l.accountCode === COA.COST_OF_GOODS_SOLD)?.accountId;
    const invAcc = net.find((l) => l.accountCode === COA.MERCHANDISE_INVENTORY)?.accountId;
    const glBefore = {
      revenue: revenue ? await accountNet(tx, tenantId, revenue.accountId) : 0,
      cogs: cogsAcc ? await accountNet(tx, tenantId, cogsAcc) : 0,
      inv: invAcc ? await accountNet(tx, tenantId, invAcc) : 0,
    };
    const bankBefore = new Map<string, { name: string; balance: number } | null>();
    for (const b of tenders.bank) if (!bankBefore.has(b.bankId)) bankBefore.set(b.bankId, await bankBalance(tx, tenantId, b.bankId));

    // 1) Mirror sale and lines.
    const rv = await nextReversalNumber(tx, tenantId);
    preview.numbers.reversal = rv;
    const mirror = await tx.query(
      `INSERT INTO shop_sales (tenant_id, branch_id, terminal_id, user_id, customer_id, loyalty_member_id, sale_number, subtotal, tax_total,
         discount_total, grand_total, total_paid, change_due, payment_method, payment_details, shift_id, barcode_value, status,
         correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id, original_shift_id, points_earned)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12, $13, $14, $15, 'Completed',
         'reversal', $16, $17, $18, $19, $20, $21, $22, $23) RETURNING id`,
      [tenantId, sale.branch_id, ctx.actor.id, sale.customer_id, sale.loyalty_member_id, rv, -num(sale.subtotal), -num(sale.tax_total),
        -num(sale.discount_total), -total, -round2(tenders.details.reduce((a, d) => a - num(d.amount), 0)), sale.payment_method,
        JSON.stringify(tenders.details), shift.shiftId, `SALE|${tenantId}|${rv}`, id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt,
        // The points the sale earned are taken back below, so the reversal carries them negated (points earned nets).
        meta.requestId, sale.shift_id ?? null, sale.loyalty_member_id ? -num(sale.points_earned) : 0]
    );
    const mirrorId = mirror[0].id as string;
    await tx.query(`UPDATE shop_sales SET terminal_id = $1, cash_source = $2, cash_source_note = $3 WHERE tenant_id = $4 AND id = $5`, [
      shift.terminalId, shift.cashSource, shift.note, tenantId, mirrorId,
    ]);
    for (const it of items) {
      await tx.query(
        `INSERT INTO shop_sale_items (tenant_id, sale_id, product_id, quantity, unit_price, tax_amount, discount_amount, subtotal, unit_cost_at_sale,
           category_id_at_sale, category_name_at_sale, subcategory_id_at_sale, subcategory_name_at_sale, category_snapshot_source, reverses_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [tenantId, mirrorId, it.product_id, -num(it.quantity), num(it.unit_price), -num(it.tax_amount), -num(it.discount_amount), -num(it.subtotal),
          it.unit_cost_at_sale, it.category_id_at_sale, it.category_name_at_sale, it.subcategory_id_at_sale, it.subcategory_name_at_sale,
          it.category_snapshot_source ?? 'sale', it.id]
      );
    }

    // 2) Stock back where it came from.
    for (const l of restock) {
      await restockLine(ctx, l, { mirrorId, rvNumber: rv, saleNumber: ref });
      if (!l.allocations.length) {
        preview.warn('ORIGINAL_BATCH_UNKNOWN', `${l.productName}: this sale is older than batch recording, so its units go back into ${l.legacyHasBatches ? 'a correction batch' : 'stock'} at the recorded cost; their expiry date is not known.`);
      }
    }

    // 3) The POS journal mirrored line for line.
    const lines = mirrorOf(net);
    await postJournal(tx, tenantId, {
      date: ctx.today, reference: rv, description: `Reversal of sale ${ref} (${ymd(sale.created_at)}): ${ctx.reason}`,
      module: 'POS', sourceId: mirrorId, lines, reversesJournalIds: journalIds,
    });
    preview.journalLines = await describeLines(tx, tenantId, lines);

    // 4) Tenders: the cash and bank balances createSale raised go back down.
    for (const b of tenders.bank) await moveBankBalance(tx, tenantId, b.bankId, -b.amount);
    if (sale.payment_method === 'Credit' && !isKhataSale(sale) && sale.customer_id) {
      await tx.query(
        `UPDATE customer_balance SET balance = balance - $1, updated_at = NOW() WHERE tenant_id = $2 AND customer_id = $3`,
        [total, tenantId, sale.customer_id]
      );
    }

    // 5) Khata: the sale's debit is reversed; payments applied to it become unapplied (on account).
    if (isKhataSale(sale) && sale.customer_id) {
      const debits = await tx.query(
        `SELECT * FROM khata_ledger WHERE tenant_id = $1 AND order_id = $2 AND type = 'debit' AND correction_status IS NULL FOR UPDATE`,
        [tenantId, id]
      );
      const balBefore = await khataBalance(tx, tenantId, sale.customer_id);
      for (const d of debits) {
        const m = await tx.query(
          `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, created_by, correction_status, reverses_id, correction_reason, corrected_by, approved_by, approved_at, correction_request_id)
           VALUES ($1, $2, $3, 'credit', $4, $5, $6, 'reversal', $7, $8, $9, $10, $11, $12) RETURNING id`,
          [tenantId, d.customer_id, id, num(d.amount), `${rv}: reversal of sale ${ref}`, meta.by, d.id, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId]
        );
        await tx.query(`UPDATE khata_ledger SET correction_status = 'reversed', reversed_by_id = $1 WHERE tenant_id = $2 AND id = $3`, [m[0].id, tenantId, d.id]);
        const applied = await tx.query(
          `SELECT amount, created_at FROM khata_ledger WHERE tenant_id = $1 AND type = 'credit' AND linked_debit_id = $2 AND correction_status IS NULL`,
          [tenantId, d.id]
        );
        for (const a of applied) {
          preview.warn('PAYMENT_UNAPPLIED', `A khata payment of Rs ${num(a.amount).toLocaleString('en-US')} (${fmtD(a.created_at)}) was applied to this sale; it stays with the customer as a payment on account.`);
        }
      }
      preview.effect({ group: 'money', label: 'Customer khata balance', before: balBefore, after: await khataBalance(tx, tenantId, sale.customer_id), unit: 'money' });
    }

    // 6) Loyalty and budget actuals.
    if (sale.loyalty_member_id && num(sale.points_earned) > 0) {
      const before = (await tx.query(`SELECT points_balance FROM shop_loyalty_members WHERE tenant_id = $1 AND id = $2`, [tenantId, sale.loyalty_member_id]))[0];
      await tx.query(
        `UPDATE shop_loyalty_members SET points_balance = GREATEST(0, points_balance - $1), lifetime_points = GREATEST(0, lifetime_points - $1),
           total_spend = GREATEST(0, total_spend - $2), visit_count = GREATEST(0, visit_count - 1), updated_at = NOW()
         WHERE tenant_id = $3 AND id = $4`,
        [num(sale.points_earned), total, tenantId, sale.loyalty_member_id]
      );
      const after = (await tx.query(`SELECT points_balance FROM shop_loyalty_members WHERE tenant_id = $1 AND id = $2`, [tenantId, sale.loyalty_member_id]))[0];
      preview.effect({ group: 'money', label: 'Loyalty points', before: num(before?.points_balance), after: num(after?.points_balance), unit: 'qty' });
    }
    if (sale.customer_id) {
      const { getBudgetService } = await import('../../budgetService.js');
      await getBudgetService().updatePosActuals(tx, tenantId, sale.customer_id, items.map((i: any) => ({ productId: i.product_id, quantity: -num(i.quantity), subtotal: -num(i.subtotal) })));
    }

    // 7) The original keeps its values; only its correction fields change.
    await tx.query(
      `UPDATE shop_sales SET correction_status = 'reversed', reversed_by_id = $1, correction_reason = $2, corrected_by = $3, approved_by = $4,
         approved_at = $5, correction_request_id = $6, updated_at = NOW() WHERE tenant_id = $7 AND id = $8`,
      [mirrorId, meta.reason, meta.by, meta.approvedBy, meta.approvedAt, meta.requestId, tenantId, id]
    );

    // 8) What changes (current state before → after).
    for (const [k, before] of onHandBefore) {
      const [productId, warehouseId] = k.split('|');
      const after = (await tx.query(`SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`, [tenantId, productId, warehouseId]))[0];
      const wn = (await tx.query(`SELECT name FROM shop_warehouses WHERE tenant_id = $1 AND id = $2`, [tenantId, warehouseId]))[0]?.name ?? 'warehouse';
      const pn = restock.find((l) => l.productId === productId)?.productName ?? 'item';
      preview.effect({ group: 'stock', label: `${pn} · ${wn}`, before, after: num(after?.quantity_on_hand), unit: 'qty' });
    }
    for (const [bankId, before] of bankBefore) {
      const after = await bankBalance(tx, tenantId, bankId);
      preview.effect({ group: 'money', label: `${before?.name ?? 'Account'} (refunded from)`, before: before?.balance ?? 0, after: after?.balance ?? 0, unit: 'money' });
    }
    if (revenue) preview.effect({ group: 'books', label: 'Sales (GL)', before: -glBefore.revenue, after: -(await accountNet(tx, tenantId, revenue.accountId)), unit: 'money' });
    if (cogsAcc) preview.effect({ group: 'books', label: 'Cost of goods sold (GL)', before: glBefore.cogs, after: await accountNet(tx, tenantId, cogsAcc), unit: 'money' });
    if (invAcc) preview.effect({ group: 'books', label: 'Inventory value (GL)', before: glBefore.inv, after: await accountNet(tx, tenantId, invAcc), unit: 'money' });
    preview.effect({ group: 'links', label: shift.label });
    if (sale.shift_id) {
      const orig = (await tx.query(`SELECT status FROM cashier_shifts WHERE tenant_id = $1 AND id = $2`, [tenantId, sale.shift_id]))[0];
      if (orig?.status === 'closed') preview.warn('SHIFT_CLOSED', "The sale's shift is closed. Its Z-slip does not change; the reversal is shown as a correction where it posts.");
    }
    return { reversal: { id: mirrorId, number: rv } };
  },
};

export async function khataBalance(tx: any, tenantId: string, customerId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS b FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`,
    [tenantId, customerId]
  );
  return round2(num(r[0]?.b));
}
