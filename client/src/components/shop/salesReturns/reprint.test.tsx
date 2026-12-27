import {describe,it,expect,vi} from 'vitest';
import {render,screen,fireEvent,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import React from 'react';
import SalesAndReturnsPage from './SalesAndReturnsPage';
import {receiptPayments} from '../../../../../server/shared/splitTender';

const api=vi.hoisted(()=>({getSales:vi.fn(),getSalesReturns:vi.fn(async()=>[]),incrementReprintCount:vi.fn(async()=>({}))}));
const print=vi.hoisted(()=>vi.fn());
vi.mock('../../../services/shopApi',()=>({shopApi:api}));
vi.mock('../../../context/POSContext',()=>({usePOS:()=>({printReceipt:print})}));
vi.mock('../../../context/AuthContext',()=>({useAuth:()=>({user:{role:'admin'}})}));
vi.mock('../../../config/edition',()=>({hasFeature:()=>false}));
vi.mock('./useSaleCorrection',()=>({useSaleCorrection:()=>({})}));
vi.mock('./SalesCorrectionTable',()=>({saleStatus:()=>({label:'Posted',className:''})}));
vi.mock('../../../utils/appToast',()=>({showAppToast:vi.fn()}));
vi.mock('../../ui/PageLayout',()=>({default:({children}:any)=><main>{children}</main>}));
describe('D01-09 existing reprint action with test printer',()=>{
 it('does not record cancelled printing and preserves gross receipt detail',async()=>{
   const fallback={saleNumber:'Synthetic',grandTotal:430,totalPaid:500,changeDue:70,
     paymentDetails:[{method:'Cash',amount:230,grossTender:300},{method:'Card',amount:200}],status:'Completed'};
   const rows=JSON.parse(process.env.R2_PRINT_ROWS||'null')||[fallback];
   api.getSales.mockResolvedValue(rows.map((row:any)=>({...row,createdAt:new Date().toISOString()})));
   print.mockResolvedValueOnce(false).mockResolvedValue(true);
   render(<MemoryRouter><SalesAndReturnsPage/></MemoryRouter>);
   const actions=await screen.findAllByRole('button',{name:'Reprint'});
   expect(actions.length).toBe(rows.length);
   fireEvent.click(actions[0]);
   await waitFor(()=>expect(print).toHaveBeenCalledTimes(1));
   expect(api.incrementReprintCount).not.toHaveBeenCalled();
   for(const [i,button] of actions.entries()){
     fireEvent.click(button);
     await waitFor(()=>expect(api.incrementReprintCount).toHaveBeenCalledTimes(i+1));
     const row=print.mock.calls.at(-1)![0];
     expect(receiptPayments(row.paymentDetails,row.grandTotal,row.totalPaid,row.changeDue)
       .map(p=>p.amount).sort()).toEqual([200,300]);
     expect(+row.changeDue).toBe(70);
   }
 });
 it('rejects conflicting gross receipt evidence',()=>{
   expect(()=>receiptPayments([{method:'Cash',amount:230,grossTender:301},{method:'Card',amount:200}],430,500,70)).toThrow(/tender/);
 });
});
