import { describe, expect, it } from 'vitest';
import { POSPaymentMethod } from '../types/pos';
import {
  filterPayFromChartAccounts,
  formatPayFromAccountLabel,
  isPosCashStylePayFromAccount,
  payFromAccountsForPosMethod,
  pickDefaultPayFromAccountId,
  resolvePayFromAccountForPos,
} from './payFromAccounts';

// 1.2.17 owner finding: Nayapay (11102) showed as "Main Bank Account" and UAT Meezan Bank (11103) as
// "Secondary Bank Account" in the POS Cash/Online/Split lists. The server now sends the configured name
// as `name` and the ledger leaf as `chart_name`; ids, codes and the Cash/Online sorting stay as they were.
const fromServer = [
  { id: 'c1', name: 'Main Cash Account', chart_name: 'Cash on Hand', code: '11101', type: 'Asset', level: 4, is_active: true, parent_account_id: 'g', funding_id: 'b1', funding_type: 'Cash' },
  { id: 'c2', name: 'Nayapay', chart_name: 'Main Bank Account', code: '11102', type: 'Asset', level: 4, is_active: true, parent_account_id: 'g', funding_id: 'b2', funding_type: 'Bank' },
  { id: 'c3', name: 'UAT Meezan Bank', chart_name: 'Secondary Bank Account', code: '11103', type: 'Asset', level: 4, is_active: true, parent_account_id: 'g', funding_id: 'b3', funding_type: 'Bank' },
];

describe('1.2.17 configured cash and bank account names', () => {
  const list = filterPayFromChartAccounts(fromServer);

  it('shows the configured names with the unchanged ids and ledger codes', () => {
    expect(list.map((a) => [a.id, formatPayFromAccountLabel(a)])).toEqual([
      ['c1', 'Main Cash Account (11101)'],
      ['c2', 'Nayapay (11102)'],
      ['c3', 'UAT Meezan Bank (11103)'],
    ]);
    expect(list.map((a) => a.chart_name)).toEqual(['Cash on Hand', 'Main Bank Account', 'Secondary Bank Account']);
  });

  it('keeps the Cash and Online lists and the defaults the same as before', () => {
    expect(payFromAccountsForPosMethod(list, POSPaymentMethod.CASH).map((a) => a.name)).toEqual(['Main Cash Account']);
    expect(payFromAccountsForPosMethod(list, POSPaymentMethod.ONLINE).map((a) => a.name)).toEqual(['Nayapay', 'UAT Meezan Bank']);
    expect(pickDefaultPayFromAccountId(list)).toBe('c1');
    expect(resolvePayFromAccountForPos(list, POSPaymentMethod.ONLINE, 'c3')?.name).toBe('UAT Meezan Bank');
  });

  it('sorts by the ledger leaf, so a bank named with "cash" stays an online account', () => {
    const bank = { id: 'c4', name: 'Cash Plus Bank', chart_name: 'Bank Account 4', code: '11110' };
    expect(isPosCashStylePayFromAccount(bank)).toBe(false);
    const drawer = { id: 'c5', name: 'Counter Drawer', chart_name: 'Cash on Hand', code: '11199' };
    expect(isPosCashStylePayFromAccount(drawer)).toBe(true);
  });

  it('still reads a cached list from 1.2.16, which has no chart_name', () => {
    const old = [{ id: 'c1', name: 'Cash on Hand', code: '11101' }, { id: 'c2', name: 'Main Bank Account', code: '11102' }];
    expect(payFromAccountsForPosMethod(old, POSPaymentMethod.CASH).map((a) => a.id)).toEqual(['c1']);
    expect(payFromAccountsForPosMethod(old, POSPaymentMethod.ONLINE).map((a) => a.id)).toEqual(['c2']);
  });
});
