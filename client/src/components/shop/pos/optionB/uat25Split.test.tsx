import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// UAT25 D-08 / MD-11: Split (cash + online) on the POS tender, through the existing SPLIT-01 path.
const v = vi.hoisted(() => ({
  pos: {
    subtotal: 430, taxTotal: 0, discountTotal: 0, grandTotal: 430, customer: null as any,
    cart: [{ productId: 'p1', quantity: 1 }], completeSale: vi.fn(async () => ({ saleNumber: 'SALE-1' })), addPayment: vi.fn(), applyGlobalDiscount: vi.fn(),
  },
  accounts: [] as any[],
}));
vi.mock('../../../../context/POSContext', () => ({ usePOS: () => v.pos }));
vi.mock('../../../../hooks/usePayFromAccounts', () => ({ usePayFromAccounts: () => ({ payFromAccounts: v.accounts, reload: async () => v.accounts }) }));
vi.mock('../../../../services/shopApi', () => ({ khataApi: { getBalance: vi.fn() }, shopApi: { getBankAccounts: vi.fn() } }));
vi.mock('./CustomerCard', () => ({ default: () => null }));
import TenderPanel from './TenderPanel';

const CASH = { id: 'c1', name: 'Main Cash Account', code: '11101', funding_type: 'Cash' };
const BANK = { id: 'b1', name: 'Synthetic Bank', code: '11102', funding_type: 'Bank' };
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const panel = () => render(<TenderPanel saveBlocked={null} onRefused={vi.fn()} onDone={vi.fn()} />);

describe('UAT25 split tender', () => {
  it('is not offered in a cash-only shop (no fake online account)', () => {
    v.accounts = [CASH];
    panel();
    expect(screen.queryByRole('tab', { name: /Split/ })).toBeNull();
  });

  it('regression anchor: 430 sale, 200 card + 300 cash, change 70 from cash; posts both legs once', async () => {
    v.accounts = [CASH, BANK];
    panel();
    fireEvent.click(screen.getByRole('tab', { name: /Split/ }));
    fireEvent.change(screen.getByLabelText('Split online amount'), { target: { value: '200' } });
    expect(screen.getByLabelText('Split cash received')).toHaveValue('230');
    fireEvent.change(screen.getByLabelText('Split cash received'), { target: { value: '300' } });
    expect(screen.getByTestId('pos-split-change')).toHaveTextContent('70.00');
    fireEvent.click(screen.getByTestId('pos-complete'));
    await waitFor(() => expect(v.pos.completeSale).toHaveBeenCalledTimes(1));
    const [legs] = v.pos.completeSale.mock.calls[0] as any[];
    expect(legs.map((l: any) => [l.method, l.amount, l.chartAccountId])).toEqual([['Cash', 300, 'c1'], ['Online', 200, 'b1']]);
  });

  it('refuses an online part that covers the whole total, a zero online part and short cash', () => {
    v.accounts = [CASH, BANK];
    panel();
    fireEvent.click(screen.getByRole('tab', { name: /Split/ }));
    expect(screen.getByTestId('pos-split-problem')).toHaveTextContent('Enter the online');
    expect(screen.getByTestId('pos-complete')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Split online amount'), { target: { value: '430' } });
    expect(screen.getByTestId('pos-split-problem')).toHaveTextContent('less than the total');
    fireEvent.change(screen.getByLabelText('Split online amount'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Split cash received'), { target: { value: '100' } });
    expect(screen.getByTestId('pos-split-problem')).toHaveTextContent('Cash short by 130.00');
    expect(screen.getByTestId('pos-complete')).toBeDisabled();
  });
});
