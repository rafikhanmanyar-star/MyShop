import {it,expect} from 'vitest';
import {paymentMix,lowStockRows} from './dashboardData';
import {zSlipHtml} from '../../components/shop/day/zSlip';

const mix=(rows:any[][])=>paymentMix({columns:['Tender','Distinct receipts','Retained PKR','Credit PKR','COD invoiced PKR','Unallocated PKR','Refunds PKR'],rows,total:rows.length,rowKinds:rows.map((_,i)=>i===rows.length-1?'total':'detail')} as any);
it('R5-01 excludes the receipt control from retained counter tender',()=>{
  expect(mix([['Cash',1,430,0,0,0,0],['Hybrid COD',3,0,0,2690,0,0],['All receipts',4,430,0,2690,0,0]])).toEqual([{label:'Cash',value:430}]);
  expect(mix([['Card',2,400],['Cash',2,460],['All receipts',2,860]]).map(p=>p.value)).toEqual([460,400]);
  for(const key of ['Hybrid COD','Khata','Allocation unavailable'])expect(mix([[key,1,0],['All receipts',1,0]])).toEqual([]);
  expect(mix([])).toEqual([]);
});
it('R5-02 binds threshold by field and never duplicates shop sales across warehouses',()=>{
  const low=(cost:number|null,threshold:number|null)=>lowStockRows({columns:['SKU','Product','Warehouse','Units','Cost','Retail','Threshold','Gap to threshold','Cost of gap'],rows:[['M','Milk','Main',3,cost,540,threshold,7,420],['M','Milk','Other',0,null,0,10,10,null]],total:2} as any,{columns:['SKU','Product','Qty'],rows:[['M','Milk',9]],total:1} as any);
  for(const cost of [180,null,240])expect(low(cost,10)[0]).toMatchObject({onHand:3,reorder:10,gap:7,sold7:null,daysLeft:null});
  expect(low(0,15)[0].reorder).toBe(15);
  expect(low(0,null)[0].reorder).toBeNull();
});
const day={businessDate:'2026-12-19',openedAt:'2026-12-19 17:00',closedAt:'2026-12-20 11:00',openingCash:3080};
const render=(closing:any,version=1)=>zSlipHtml('Fixture',day,{version,stats:{totalSales:0,totalTransactions:0,expectedCash:3080},closing});
it('R5-03 incomplete final figures cannot render a balanced document',()=>{
  const good={expected:3080,actual:3080,variance:0};
  expect(()=>render({expected:3080})).toThrow(/incomplete|unavailable/i);
  for(const key of ['expected','actual','variance'])for(const value of [null,undefined,' ','',Infinity,NaN,false,{},'0xC08'])
    expect(()=>render({...good,[key]:value})).toThrow();
  expect(()=>render({...good,actual:0})).toThrow();
  expect(()=>render(good,99)).toThrow();
  for(const variance of [-20,0,20])expect(render({...good,actual:3080+variance,variance})).toContain('3,080');
});
