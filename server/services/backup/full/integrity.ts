/**
 * Source-data anomalies (decisions D11/D12 and the owner's list of known anomalies).
 *
 * A Full Backup/Restore preserves the supported business history FAITHFULLY. It does not repair it. These queries describe what
 * the history contains that a stricter application would not have created; they run on the source snapshot (recorded in the
 * manifest) and again on the restored destination (the Post-Restore Integrity Report). The restore gate asks "did the destination
 * reproduce the source?", never "is the source perfect?"; repairs are a separate, explicit workflow.
 */
import type { SourceAnomaly } from './format.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;

const ACTIVE_ORDER_STATUSES = `('Pending', 'Confirmed', 'Preparing', 'Ready', 'Out for Delivery', 'Accepted', 'Processing')`;

export async function computeAnomalies(q: Q, tenantId: string): Promise<SourceAnomaly[]> {
  const one = async (sql: string) => (await q(sql, [tenantId]))[0] ?? {};
  const out: SourceAnomaly[] = [];
  const add = (code: string, description: string, count: number, detail?: Record<string, unknown>) => { if (count > 0) out.push({ code, description, count, ...(detail ? { detail } : {}) }); };

  const drift = await one(
    `WITH l AS (
       SELECT i.product_id, i.warehouse_id, i.quantity_on_hand AS q,
              COALESCE((SELECT SUM(b.quantity_remaining) FROM inventory_batches b WHERE b.tenant_id = i.tenant_id AND b.product_id = i.product_id AND b.warehouse_id = i.warehouse_id), 0) AS bs
         FROM shop_inventory i WHERE i.tenant_id = $1)
     SELECT COUNT(*) FILTER (WHERE bs <> GREATEST(q, 0))::int AS lines,
            COALESCE(SUM(bs - GREATEST(q, 0)) FILTER (WHERE bs <> GREATEST(q, 0)), 0)::text AS units,
            COUNT(*) FILTER (WHERE bs > GREATEST(q, 0))::int AS excess_lines,
            COUNT(*) FILTER (WHERE bs < GREATEST(q, 0))::int AS short_lines FROM l`
  );
  add('BATCH_STOCK_DRIFT', 'SKU/store lines whose batches do not add up to the stock count (batches minus stock, positive stock only)', Number(drift.lines ?? 0), { netUnits: drift.units, excessLines: drift.excess_lines, shortLines: drift.short_lines });

  const neg = await one(`SELECT COUNT(*)::int AS n, COALESCE(SUM(quantity_on_hand), 0)::text AS units FROM shop_inventory WHERE tenant_id = $1 AND quantity_on_hand < 0`);
  add('NEGATIVE_STOCK', 'Stock lines below zero (preserved exactly)', Number(neg.n ?? 0), { units: neg.units });

  const dup = await one(`SELECT COUNT(*)::int AS groups, COALESCE(SUM(n), 0)::int AS skus FROM (SELECT COUNT(*) AS n FROM shop_products WHERE tenant_id = $1 AND barcode IS NOT NULL AND barcode <> '' GROUP BY barcode HAVING COUNT(*) > 1) g`);
  add('DUPLICATE_BARCODE', 'Barcodes shared by more than one SKU (preserved exactly)', Number(dup.groups ?? 0), { skus: dup.skus });

  const ws = await one(`SELECT COUNT(*) FILTER (WHERE name <> btrim(name))::int AS names, COUNT(*) FILTER (WHERE sku <> btrim(sku))::int AS skus FROM shop_products WHERE tenant_id = $1`);
  add('NAME_WHITESPACE', 'Product names with leading or trailing spaces (preserved exactly)', Number(ws.names ?? 0));
  add('SKU_WHITESPACE', 'SKU codes with leading or trailing spaces (preserved exactly)', Number(ws.skus ?? 0));

  const led = await one(`SELECT COUNT(*)::int AS n, COALESCE(SUM(d), 0)::text AS net FROM (SELECT SUM(debit) - SUM(credit) AS d FROM ledger_entries WHERE tenant_id = $1 GROUP BY journal_entry_id HAVING SUM(debit) <> SUM(credit)) q`);
  add('LEDGER_UNBALANCED_JOURNAL', 'Journals whose debits and credits differ (preserved exactly)', Number(led.n ?? 0), { netDifference: led.net });

  const paid = await one(`SELECT COUNT(*)::int AS n, COALESCE(MAX(total_paid), 0)::text AS max FROM shop_sales WHERE tenant_id = $1 AND total_paid > 1000000 AND total_paid > 10 * grand_total`);
  add('ABSURD_TOTAL_PAID', 'Sales whose total_paid is far beyond the invoice (preserved exactly; never use total_paid as a control)', Number(paid.n ?? 0), { largest: paid.max });

  const mv = await one(
    `WITH m AS (SELECT product_id, warehouse_id, SUM(quantity) AS s FROM shop_inventory_movements WHERE tenant_id = $1 GROUP BY product_id, warehouse_id)
     SELECT COUNT(*)::int AS n FROM shop_inventory i LEFT JOIN m ON m.product_id = i.product_id AND m.warehouse_id = i.warehouse_id WHERE i.tenant_id = $1 AND i.quantity_on_hand <> COALESCE(m.s, 0)`
  );
  add('COUNTER_LEDGER_MISMATCH', 'Stock lines whose counter differs from the sum of their movements (preserved exactly)', Number(mv.n ?? 0));

  const res = await one(
    `SELECT COUNT(*) FILTER (WHERE quantity_reserved <> 0)::int AS rows, COALESCE(SUM(quantity_reserved), 0)::text AS units,
            (SELECT COUNT(*)::int FROM mobile_orders WHERE tenant_id = $1 AND status IN ${ACTIVE_ORDER_STATUSES}) AS active_orders
       FROM shop_inventory WHERE tenant_id = $1`
  );
  add('STALE_RESERVATION', 'Stock rows holding reserved quantity for mobile orders (reset to 0 on a Cloud restore)', Number(res.rows ?? 0), { units: res.units, activeMobileOrders: res.active_orders });

  const sh = await one(`SELECT COUNT(*)::int AS n, MIN(opening_time)::text AS since FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open'`);
  add('OPEN_SHIFT', 'Cashier shifts still open in the source (restored as history, not as an active shift)', Number(sh.n ?? 0), { oldestOpeningTime: sh.since });

  const sl = await one(`SELECT COUNT(*)::int AS n FROM shop_sales WHERE tenant_id = $1 AND shift_id IS NULL`);
  add('SALES_WITHOUT_SHIFT', 'Sales with no shift', Number(sl.n ?? 0));

  return out;
}
