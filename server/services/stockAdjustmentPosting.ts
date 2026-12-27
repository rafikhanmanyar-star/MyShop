/**
 * uat.32 (Rafi, 27 Dec, item 1): which account takes the other side of a manual stock change. Kept in this one place so
 * the rule is easy to read and to change. Stock itself is always 11301 Merchandise Inventory. MyShop has no "setup or
 * migration complete" record that every edition and upgraded shop carries, so the rule reads existing history:
 *
 *  1. Loss reasons (Damaged Goods, Theft/Loss, Expired Items, Quality Control): 51002 Inventory Shrinkage, always.
 *     Used as an increase, they undo a loss (credit 51002).
 *  2. Opening loads (the Excel stock import, the portable import) and transfers: 31005 Opening Balance Equity.
 *  3. An increase that is the item's first stock movement in that warehouse: 31005 (its opening quantity there; covers a
 *     product added later, a new warehouse or a new branch).
 *  4. Before the shop's first sale (POS, any status once rung, or a delivered online order): 31005, except for an item
 *     already bought on a posted purchase bill, which goes to 51002 unless the reason is Data Correction.
 *  5. After the shop's first sale: 51002 (a count shortage is a loss; a count over or found stock undoes one).
 *
 * uat.33 (Rafi, 27 Dec, item 1): a reason typed by hand (quick Adjust on the Stock screen, or the API) is not one of the
 * eight codes the New adjustment dialog saves. It goes to 51002 in either direction (a decrease is a loss, an increase
 * undoes one), whatever the words, except an increase that is the item's first stock in that warehouse (rule 3, 31005).
 * A stock count line is read as the code Reconciliation (rules 3 to 5), unless its typed reason names a loss (LOSS_WORDS,
 * any capitals): then it is a loss code (rule 1, 51002). The typed text is kept on the movement and the journal.
 * Earlier journals are never rewritten.
 */
import { COA } from '../constants/accountCodes.js';

export const LOSS_REASONS = ['Damaged Goods', 'Theft/Loss', 'Expired Items', 'Quality Control'] as const;
export const CORRECTION_REASON = 'Data Correction';
/** The eight codes New adjustment saves (client NewAdjustmentDialog REASON_CODES). Any other reason is typed by hand. */
export const REASON_CODES = ['Damaged Goods', 'Theft/Loss', 'Found Stock', 'Reconciliation', 'Expired Items', 'Quality Control', 'Data Correction', 'Other'] as const;
/** uat.33: count-line reasons read as a loss: the loss codes, the labels New adjustment shows for them, and plain words. */
export const LOSS_WORDS = ['damaged goods', 'theft/loss', 'expired items', 'quality control', 'damaged', 'lost or stolen', 'expired',
  'quality check', 'damage', 'theft', 'lost', 'stolen', 'expiry', 'broken'] as const;

/** New adjustment saves "Code: notes"; the code is the part before the first colon. */
export function reasonCode(reason: string | null | undefined): string {
  const r = String(reason ?? '').trim();
  const i = r.indexOf(':');
  return (i >= 0 ? r.slice(0, i) : r).trim();
}

export interface StockHistory {
  /** The shop has rung a sale (any status) or delivered an online order. */
  shopSold: boolean;
  /** The item is on a posted purchase bill, in any warehouse. */
  purchased: boolean;
  /** The item has no stock movement and no stock yet in this warehouse (read before this change is recorded). */
  firstInWarehouse: boolean;
}

export type OffsetAccount = typeof COA.OPENING_BALANCE_EQUITY | typeof COA.INVENTORY_SHRINKAGE;

/** The code the rule reads: a count line is Reconciliation unless its reason names a loss (then Damaged Goods). */
export function effectiveCode(reason: string | null | undefined, countLine?: boolean): string {
  const code = reasonCode(reason);
  if (!countLine) return code;
  return (LOSS_WORDS as readonly string[]).includes(code.toLowerCase()) ? 'Damaged Goods' : 'Reconciliation';
}

export function adjustmentOffsetCode(p: { type: string; reason?: string | null; quantity: number; openingLoad?: boolean; countLine?: boolean } & StockHistory): OffsetAccount {
  const code = effectiveCode(p.reason, p.countLine);
  if (p.type === 'Adjustment' && !p.openingLoad && (LOSS_REASONS as readonly string[]).includes(code)) return COA.INVENTORY_SHRINKAGE; // 1
  if (p.type !== 'Adjustment' || p.openingLoad) return COA.OPENING_BALANCE_EQUITY; // 2
  if (p.quantity > 0 && p.firstInWarehouse) return COA.OPENING_BALANCE_EQUITY; // 3
  if (!(REASON_CODES as readonly string[]).includes(code)) return COA.INVENTORY_SHRINKAGE; // uat.33: typed by hand
  if (!p.shopSold) return p.purchased && code !== CORRECTION_REASON ? COA.INVENTORY_SHRINKAGE : COA.OPENING_BALANCE_EQUITY; // 4
  return COA.INVENTORY_SHRINKAGE; // 5
}

/** Facts the rule needs, read inside the adjustment's transaction before its movement is written. */
export async function stockHistory(client: any, tenantId: string, productId: string, warehouseId: string): Promise<StockHistory> {
  const [r] = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM shop_sales s WHERE s.tenant_id = $1 AND s.status IN ('Completed', 'Refunded', 'Void'))
       OR EXISTS (SELECT 1 FROM mobile_orders mo WHERE mo.tenant_id = $1 AND mo.status = 'Delivered')
       OR EXISTS (SELECT 1 FROM shop_inventory_movements m WHERE m.tenant_id = $1 AND m.type IN ('Sale', 'MobileSale')) AS shop_sold,
       EXISTS (SELECT 1 FROM purchase_bill_items bi JOIN purchase_bills b ON b.id = bi.purchase_bill_id AND b.tenant_id = bi.tenant_id
                WHERE bi.tenant_id = $1 AND bi.product_id = $2 AND b.is_posted)
       OR EXISTS (SELECT 1 FROM shop_inventory_movements m WHERE m.tenant_id = $1 AND m.product_id = $2 AND m.type = 'Purchase') AS purchased,
       NOT EXISTS (SELECT 1 FROM shop_inventory_movements m WHERE m.tenant_id = $1 AND m.product_id = $2 AND m.warehouse_id = $3)
       AND NOT EXISTS (SELECT 1 FROM shop_inventory i WHERE i.tenant_id = $1 AND i.product_id = $2 AND i.warehouse_id = $3
                        AND i.quantity_on_hand <> 0) AS first_in_warehouse`,
    [tenantId, productId, warehouseId]
  );
  return { shopSold: !!r?.shop_sold, purchased: !!r?.purchased, firstInWarehouse: !!r?.first_in_warehouse };
}
