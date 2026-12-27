/**
 * uat.30 N-4: stock valued the way the books (11301 Merchandise Inventory) hold it: each batch at its own cost, and units
 * outside any batch (a product never bought on a bill) at the product cost they were booked at (UAT25 I-02). Expired batches
 * are still stock on hand and count. The same rows serve the balance sheet, the dashboard's stock value and the stock reports,
 * so they agree with each other and with 11301.
 *
 * `rows(t)` is a SELECT of product_id, warehouse_id, qty, value per stock row of tenant parameter `t` (for example '$1').
 */
export function stockValueRows(t: string): string {
  return `SELECT i.product_id, i.warehouse_id, i.quantity_on_hand AS qty,
      COALESCE(b.value, 0)
        + GREATEST(i.quantity_on_hand - COALESCE(b.qty, 0), 0) * COALESCE(NULLIF(p.average_cost, 0), p.cost_price, 0) AS value
    FROM shop_inventory i
    JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
    LEFT JOIN (
      SELECT product_id, warehouse_id, SUM(quantity_remaining) AS qty, SUM(quantity_remaining * cost_price) AS value
      FROM inventory_batches WHERE tenant_id = ${t} AND quantity_remaining > 0 GROUP BY product_id, warehouse_id
    ) b ON b.product_id = i.product_id AND b.warehouse_id = i.warehouse_id
    WHERE i.tenant_id = ${t}`;
}
