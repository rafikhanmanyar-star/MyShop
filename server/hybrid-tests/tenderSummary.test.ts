import {describe,expect,it} from 'vitest';
import {tenderSummary} from '../services/reporting/tenderSummary.js';

const ticket=(method:string,amount:number,details:unknown,status:string|null=null)=>({
  payment_method:method,grand_total:amount,payment_details:details,correction_status:status,change_due:70
});
describe('R4 retained tender and custody separation',()=>{
  it('deduplicates repeated legs and gross or retained change',()=>{
    const rows=tenderSummary([
      ticket('Cash',430,[{method:'Cash',amount:500}]),
      ticket('Cash',430,[{method:'Cash',amount:430}]),
      ticket('Card',430,[{method:'Card',amount:100},{type:'card',amount:100},{type:'cash',amount:230}])
    ],[]).rows;
    expect(rows).toEqual([['Card',1,200,0,0,0,0],['Cash',3,1090,0,0,0,0],['All receipts',3,1060+230,0,0,0,0]]);
  });
  it('reports refunds, credit, COD invoice, unsupported prior allocations independently',()=>{
    const rows=tenderSummary([
      ticket('Cash',40,null),ticket('Card',50,[{method:'Card',amount:15}]),ticket('credit',25,null),
      ticket('Hybrid COD',1040,[{type:'Cash',amount:1000}]),
      ticket('Cash',20,[{method:'Cash',amount:10},{type:'khata',amount:10}])
    ],[{refund_method:'cash',total_return_amount:7}]).rows;
    expect(rows.at(-1)).toEqual(['All receipts',5,10,35,1040,90,7]);
    expect(rows).toContainEqual(['Hybrid COD',1,0,0,1040,0,0]);
  });
  it('deducts documented change from a gross cash leg in either order, once',()=>{
    const legs=[{method:'Cash',amount:300},{method:'Card',amount:200}];
    for (const split of [legs,[...legs].reverse()]){
      expect(tenderSummary([ticket('Split',430,split)],[]).rows).toEqual([
        ['Card',1,200,0,0,0,0],['Cash',1,230,0,0,0,0],['All receipts',1,430,0,0,0,0]
      ]);
    }
    expect(tenderSummary([ticket('Split',430,[{method:'Cash',amount:20},{method:'Card',amount:480}])],[]).rows[0][5]).toBe(430);
  });
  it('nets signed reversals without another ticket',()=>{
    expect(tenderSummary([ticket('Card',40,[{type:'Card',amount:40}]),
      ticket('Card',-40,[{type:'Card',amount:-40}],'reversal')],[]).rows.at(-1)).toEqual(['All receipts',1,0,0,0,0,0]);
  });
});
