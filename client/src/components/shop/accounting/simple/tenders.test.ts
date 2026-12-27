import {it, expect} from 'vitest';
import {parseTenders} from './moneyData';

const columns=['Tender','Distinct receipts','Retained PKR','Credit PKR','COD invoiced PKR','Unallocated PKR','Refunds PKR'];
const data={columns,rows:[['Cash',1,230,0,0,0,10],['Card',1,200,0,0,0,0],['Hybrid COD',3,0,0,2690,0,0],['All receipts',4,430,0,2690,0,10]],total:4};
it('counts a split once and keeps COD, refunds and tender legs apart',()=>{
  const r=parseTenders(data);
  expect(r.total).toMatchObject({receipts:4,retained:430,cod:2690,refunds:10});
  expect(r.details.map(t=>t.retained)).toEqual([230,200,0]);
  expect(parseTenders({...data,columns:[...columns].reverse(),rows:data.rows.map(r=>[...r].reverse())})).toEqual(r);
});
it('accepts an empty month only with a valid contract',()=>{
  expect(parseTenders({columns,rows:[],total:0}).total.receipts).toBe(0);
  for(const invalid of [null,{columns:['Payment','Orders','Revenue'],rows:[],total:0},{...data,columns:columns.slice(1)},
     {...data,rows:data.rows.slice(0,3),total:3},{...data,total:5},{...data,rows:data.rows.map(row=>row.map(v=>v===230?null:v))},
     {...data,rows:data.rows.map(row=>row.map(v=>v===430?500:v))}])
    expect(()=>parseTenders(invalid!)).toThrow();
});
