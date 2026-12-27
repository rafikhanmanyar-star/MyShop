import React from 'react';
import {it,expect,vi} from 'vitest';
import {render,screen,fireEvent} from '@testing-library/react';
import FinancialStatements,{allZero} from './FinancialStatements';
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({tenant:{name:'Test'}})}));
vi.mock('../../../context/AccountingContext',()=>({useAccounting:()=>({
  accounts:['Income','Expense','Asset','Liability','Equity'].map((type,i)=>({type,id:i,code:'Z'+i,name:'Zero '+type,balance:0,totalDebit:0,totalCredit:0})),
  totalRevenue:0,grossProfit:0,netMargin:0,totalCOGS:0,totalExpenses:0,netProfit:0,totalAssets:0,totalLiabilities:0,totalEquity:0
})}));
it('retains unknowns, negative and offsetting accounts',()=>{
  for(const balance of [null,undefined,-1,0.00001,NaN])expect(allZero({balance,totalDebit:0,totalCredit:0})).toBe(false);
  expect(allZero({balance:0,totalDebit:1,totalCredit:1})).toBe(false);
});
it('keeps independent statement filters and invokes print on current statement',()=>{
  render(<FinancialStatements/>);
  const toggle=()=>screen.getByRole('checkbox',{name:/Hide zero/});
  expect(screen.getByText(/Zero Income/)).toBeTruthy();
  fireEvent.click(toggle());
  expect(screen.queryByText(/Zero Income/)).toBeNull();
  fireEvent.click(screen.getByText('Balance Sheet'));
  expect(screen.getByText(/Zero Asset/)).toBeTruthy();
  fireEvent.click(toggle());
  expect(screen.queryByText(/Zero Asset/)).toBeNull();
  fireEvent.click(screen.getByText('Profit & Loss'));
  expect((toggle() as HTMLInputElement).checked).toBe(true);
  const print=vi.spyOn(window,'print').mockImplementation(()=>{});
  fireEvent.click(screen.getByText('Print PDF'));
  expect(print).toHaveBeenCalledOnce();
  print.mockRestore();
});