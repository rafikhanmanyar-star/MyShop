import { allocateSplit } from '../../../../../../server/shared/splitTender';
/**
 * WP-08: the createSale payload, as a pure function (extracted unchanged from POSContext.completeSale). A parity test
 * compares it byte for byte with the old inline code for fixture carts, so the new screen can't change what is posted.
 */
import type { POSCartItem, POSCustomer } from '../../../../types/pos';

export interface SalePayloadInput {
  cart: POSCartItem[];
  customer: POSCustomer | null;
  totals: { subtotal: number; taxTotal: number; discountTotal: number; grandTotal: number };
  /** WP-08-Q6: the shop's prices include tax (the line's tax is inside its price, not added). */
  taxInclusive?: boolean;
  payments: any[];
  totalPaid: number;
  changeDue: number;
  saleNumber: string;
  branchId: string | null;
  terminalId: string | null;
  userId: string | null;
  shiftId: string | null;
  createdAt: string;
}

export function buildSalePayload(i: SalePayloadInput) {
  // Validate the plan while preserving the gross tender for receipts and queued checkout.
  allocateSplit(i.payments, i.totals.grandTotal, i.totalPaid, i.changeDue);
  return {
    branchId: i.branchId ?? undefined,
    terminalId: i.terminalId ?? undefined,
    userId: i.userId ?? undefined,
    shiftId: i.shiftId ?? undefined,
    customerId: i.customer?.id,
    loyaltyMemberId: i.customer?.loyaltyMemberId ?? null,
    saleNumber: i.saleNumber,
    subtotal: i.totals.subtotal,
    taxTotal: i.totals.taxTotal,
    discountTotal: i.totals.discountTotal,
    grandTotal: i.totals.grandTotal,
    totalPaid: i.totalPaid,
    changeDue: i.changeDue,
    paymentMethod: i.payments.length > 1 ? 'Multiple' : i.payments[0]?.method || 'Cash',
    paymentDetails: i.payments,
    items: i.cart.map((item) => ({
      productId: item.productId,
      name: item.name, // Include name for receipt printing
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      taxAmount: item.taxAmount,
      discountAmount: item.discountAmount,
      subtotal: item.unitPrice * item.quantity - item.discountAmount + (i.taxInclusive ? 0 : item.taxAmount),
    })),
    createdAt: i.createdAt,
  };
}
