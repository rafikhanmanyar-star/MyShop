import { describe, expect, it } from 'vitest';
import { reducer } from '../../../mobile/src/context/AppContext';

// UAT25 D-09: the customer app cart never holds more than the stock shown (QA E3-stock: 4 in cart, 2 in stock).
const item = (quantity: number, available_stock = 2) => ({
  productId: 'p1', name: 'Alpha Last Packet', sku: 'A1', price: 90, tax_rate: 0, quantity, available_stock,
} as any);
const base = { cart: [], offerBundles: [] } as any;

describe('UAT25 customer cart stock limit', () => {
  it('Add 2 then Add 2 more with only 2 in stock: the second add is refused with a message', () => {
    const one = reducer(base, { type: 'ADD_TO_CART', item: item(2) } as any);
    expect(one.cart[0].quantity).toBe(2);
    const two = reducer(one, { type: 'ADD_TO_CART', item: item(2) } as any);
    expect(two.cart[0].quantity).toBe(2);
    expect(two.toast).toMatch(/Only 2 in stock \(2 already in your cart\)/);
  });

  it('within stock is accepted; out of stock is refused', () => {
    expect(reducer(base, { type: 'ADD_TO_CART', item: item(1, 5) } as any).cart[0].quantity).toBe(1);
    expect(reducer(base, { type: 'ADD_TO_CART', item: item(1, 0) } as any).toast).toBe('Out of stock.');
  });
});
