/**
 * WP-08 parity: the extracted payload builder must post exactly what the old inline code in POSContext.completeSale
 * posted (frozen copy below, from commit 13802de), for a cash cart, a khata cart, and a cart with tax and discounts.
 */
import { describe, expect, it } from 'vitest';
import { buildSalePayload } from './buildSalePayload';
import { taxTotals } from '../../../../shared/salesTax';

// Frozen copy of the pre-WP-08 inline code (the closure variables become parameters). Do not edit.
function oldInline(cart: any[], customer: any, totals: any, currentPayments: any[], currentTotalPaid: number, currentChangeDue: number, saleNumber: string,
  selectedBranchId: string | null, selectedTerminalId: string | null, currentUserId: string | null, currentShift: any, now: string) {
  return {
    branchId: selectedBranchId ?? undefined,
    terminalId: selectedTerminalId ?? undefined,
    userId: currentUserId ?? undefined,
    shiftId: currentShift?.id ?? undefined,
    customerId: customer?.id,
    loyaltyMemberId: customer?.loyaltyMemberId ?? null,
    saleNumber,
    subtotal: totals.subtotal,
    taxTotal: totals.taxTotal,
    discountTotal: totals.discountTotal,
    grandTotal: totals.grandTotal,
    totalPaid: currentTotalPaid,
    changeDue: currentChangeDue,
    paymentMethod: currentPayments.length > 1 ? 'Multiple' : currentPayments[0]?.method || 'Cash',
    paymentDetails: currentPayments,
    items: cart.map(item => ({
      productId: item.productId,
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      taxAmount: item.taxAmount,
      discountAmount: item.discountAmount,
      subtotal: (item.unitPrice * item.quantity) - item.discountAmount + item.taxAmount
    })),
    createdAt: now
  };
}

const line = (id: string, name: string, qty: number, price: number, disc = 0, tax = 0) => ({
  id: `l-${id}`, productId: id, name, sku: id, quantity: qty, unitPrice: price, discountAmount: disc, discountPercentage: 0, taxAmount: tax, taxRate: 0,
});
const now = '2026-09-28T10:00:00.000Z';
const fixtures = [
  {
    name: 'cash',
    cart: [line('p1', 'Tapal Danedar 190g', 2, 350), line('p2', 'Milkpak 1L', 1, 290)],
    customer: null,
    totals: { subtotal: 990, taxTotal: 0, discountTotal: 0, grandTotal: 990 },
    payments: [{ id: 'x', method: 'Cash', amount: 1000, chartAccountId: 'acc-cash', chartAccountName: 'Cash on Hand' }],
    totalPaid: 1000, changeDue: 10, shift: { id: 'shift-1' }, terminal: 't1', branch: 'b1', user: 'u1',
  },
  {
    name: 'khata for a customer',
    cart: [line('p3', 'Dalda 2.5kg', 1, 1450)],
    customer: { id: 'c1', name: 'Haji Karim', phone: '0300', loyaltyMemberId: 'lm1', points: 0, creditLimit: 0, balance: 0, tier: 'Standard' },
    totals: { subtotal: 1450, taxTotal: 0, discountTotal: 0, grandTotal: 1450 },
    payments: [{ id: 'y', method: 'Khata / Credit', amount: 1450 }],
    totalPaid: 1450, changeDue: 0, shift: null, terminal: null, branch: null, user: 'u2',
  },
  {
    name: 'tax and discounts, two tenders',
    cart: [line('p4', 'Surf 500g', 3, 310, 30, 13.95), line('p5', 'Lifebuoy', 2, 95, 0, 0)],
    customer: null,
    totals: { subtotal: 1120, taxTotal: 13.95, discountTotal: 30, grandTotal: 1103.95 },
    payments: [{ id: 'a', method: 'Cash', amount: 600 }, { id: 'b', method: 'Card', amount: 503.95, chartAccountId: 'acc-bank' }],
    totalPaid: 1103.95, changeDue: 0, shift: { id: 'shift-2' }, terminal: 't2', branch: 'b2', user: 'u3',
  },
];

describe('WP-08 sale payload parity', () => {
  it.each(fixtures)('$name: byte-identical to the old code', (f) => {
    const old = oldInline(f.cart, f.customer, f.totals, f.payments, f.totalPaid, f.changeDue, 'SALE-1', f.branch, f.terminal, f.user, f.shift, now);
    const next = buildSalePayload({
      cart: f.cart as any, customer: f.customer as any, totals: f.totals, payments: f.payments, totalPaid: f.totalPaid, changeDue: f.changeDue,
      saleNumber: 'SALE-1', branchId: f.branch, terminalId: f.terminal, userId: f.user, shiftId: f.shift?.id ?? null, createdAt: now,
    });
    expect(JSON.stringify(next)).toBe(JSON.stringify(old));
  });
});

describe('WP-08-Q6 sales tax in the payload (the server checks it against the same rule)', () => {
  const tea = { productId: 'p1', name: 'Tea', quantity: 2, unitPrice: 300, discountAmount: 30, taxRate: 17 };
  const make = (inclusive: boolean) => {
    const t = taxTotals({ registered: true, inclusive }, [{ unitPrice: 300, quantity: 2, discountAmount: 30, rate: 17 }]);
    const cart = [{ ...tea, taxAmount: t.lines[0].tax }];
    return buildSalePayload({
      cart: cart as any, customer: null as any, totals: { subtotal: 600, taxTotal: t.tax, discountTotal: 30, grandTotal: t.gross }, payments: [], totalPaid: t.gross, changeDue: 0,
      saleNumber: 'S', branchId: null, terminalId: null, userId: null, shiftId: null, createdAt: now, taxInclusive: inclusive,
    });
  };
  it('prices exclude tax: the line pays price − discount + tax', () => {
    const p = make(false);
    expect(p.items[0].taxAmount).toBe(96.9);
    expect(p.items[0].subtotal).toBe(666.9);
    expect(p.grandTotal).toBe(666.9);
  });
  it('prices include tax: the line pays price − discount; its tax is inside', () => {
    const p = make(true);
    expect(p.items[0].taxAmount).toBe(82.82);
    expect(p.items[0].subtotal).toBe(570);
    expect(p.grandTotal).toBe(570);
  });
});
