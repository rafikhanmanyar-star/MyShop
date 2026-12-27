import {describe,it,expect,vi} from 'vitest';
import {projectQueue,stage,type Ticket} from './hybridOrderCenter';
import {zSlipHtml} from '../components/shop/day/zSlip';
vi.mock('./apiClient',()=>({apiClient:{}}));
vi.mock('./printer/printDocument',()=>({printDocument:vi.fn()}));
const order={id:'tea',version:1,state:'accepted',created:'2026-12-18T04:00:00Z',expires:'',reason:null,
 items:[{name:'Garden milk',qty:'2',unit:'bottle',ratio:1,amount:36000,price:'180'},{name:'Breakfast tea',qty:'1',unit:'box',ratio:1,amount:25000,price:'250'}],subtotal:61000,
 dispatch:{assignment:'a',stage:'invoiced',rider:'r',ticket:{invoice:'HI-1',challan:'HC-1',picked:1,handed:20000},proof:{collected:61000}}
} satisfies Ticket;
const data={orders:[order],warning:null,now:2};
describe('unified order workspace',()=>{
 it('keeps invoiced sales out of unpaid while rider cash is outstanding',()=>{
   const r=projectQueue(data,'delivered','hi-1');
   expect(r.counts).toMatchObject({all:1,new:0,delivered:1,unpaid:0});
   expect(r.items[0]).toMatchObject({display_status:'Delivered · Invoiced',grand_total:610});
   expect(projectQueue(data,'all','GARDEN').items).toHaveLength(1);
   expect(projectQueue(data,'all','unknown').items).toHaveLength(0);
 });
 it('keeps pending proof separate from successful delivery',()=>{
   expect(stage({...order,dispatch:{...order.dispatch,stage:'transit'}})).toBe('Pending posting review');
   expect(stage({...order,dispatch:{...order.dispatch,stage:'failed'}})).toContain('inspection');
 });
 it('separates receipts from counter sales without changing historical slips',()=>{
   const day={businessDate:'2026-12-18',openingCash:0,openedAt:'2026-12-18',closedAt:null};
   const render=(riderCashReceived?:number)=>zSlipHtml('Synthetic',day,{stats:{totalSales:430,totalTransactions:1,cashCollected:430,...(riderCashReceived?{riderCashReceived,paymentBreakdown:[{method:'Cash',amount:430},{method:'Rider receipts',amount:riderCashReceived}]}:{}),expectedCash:430+(riderCashReceived??0)},closing:{actual:430+(riderCashReceived??0),expected:430+(riderCashReceived??0),variance:0}});
   expect(()=>zSlipHtml('Synthetic',day,{stats:{totalSales:430,totalTransactions:1,cashCollected:430,riderCashReceived:610,expectedCash:1040},closing:{actual:1040,expected:1040,variance:0}})).toThrow(/incomplete/)
   expect(render()).not.toContain('Rider cash received');
   expect(render(610)).toMatch(/Cash sales[^\n]+430/);
   expect(render(200)).toMatch(/Rider cash received[^\n]+200/);
   expect(render(610)).toMatch(/Rider cash received[^\n]+610/);
 });
});
