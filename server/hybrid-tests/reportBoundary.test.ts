import { it, expect,vi,afterEach } from 'vitest';
import { completeReport } from '../shared/completeReport.js';
import { runReportDataQuery,resultToCsv } from '../services/reporting/reportQueryRunner.js';

const state=vi.hoisted(()=>({size:501,fail:-1,reads:[] as number[]}));
vi.mock('../services/databaseService.js',()=>({
  ensureStorageTimezone:async()=>{},
  getDatabaseService:()=>({getType:()=> 'postgres',query:async (sql:string,params:any[])=>{
    if(!/purchase_bills|ledger_entries|FROM accounts/i.test(sql))return [];
    const offset=sql.includes('OFFSET')?params.at(-1):0;
    state.reads.push(offset);
    if(state.fail===offset)throw Error('synthetic upstream rejection');
    return Array.from({length:Math.min(500,state.size-offset)},(_,n)=>({
      bill_number:'PB-'+(offset+n),vendor:'Test',balance_due:'1',bill_date:'2026-12-19'
    }));
  }})
}));
vi.mock('../utils/shopTimezone.js',async orig=>({...await orig<any>(),resolveTenantTimezone:async()=> 'Asia/Karachi'}));
afterEach(()=>{state.size=501;state.fail=-1;state.reads=[]});
const load=(key:string)=>{
  const [category,slug]=key.split('/');
  return completeReport(slug,500,offset=>runReportDataQuery(category,slug,{tenantId:'test',dateFrom:'2026-12-19',dateTo:'2026-12-20',limit:500,offset}));
};
for(const path of ['financial/accounts-payable-aging','suppliers/outstanding-payables']){
  it.each([0,1,499,500,501,5001])(path+' full ID and money %i', async size=>{
    state.size=size;
    const table=await load(path);
    expect(table.columns).toContain('Bill #');
    expect(table.total).toBe(size);
    expect(table.rows.map(r=>r[1])).toEqual(Array.from({length:size},(_,i)=>'PB-'+i));
    expect(table.rows.reduce((n,r)=>n+Number(r[2]),0)).toBe(size);
    expect(resultToCsv(table).split('\n')).toHaveLength(size+1);
  });
  it.each([[501,0],[501,500],[5001,2500],[5001,5000]])(path+' %i reject at offset %i and retry',async(size,fail)=>{
    state.size=size;state.fail=fail;
    await expect(load(path)).rejects.toThrow();
    expect(state.reads.at(-1)).toBe(fail);
    state.fail=-1;state.reads=[];
    expect((await load(path)).total).toBe(size);
    expect(state.reads[0]).toBe(0);
  });
}
it.each(['profit-loss','balance-sheet'])('propagates %s failure',async slug=>{
  state.fail=0;await expect(load('financial/'+slug)).rejects.toThrow();
});
it('aborts on later Notice and cancellation',async()=>{
  const part=async(offset:number)=>({columns:[offset?'Notice':'ID'],rows:[[1]],total:1});
  await expect(completeReport('test',1,part)).rejects.toThrow();
  await expect(completeReport('test',1,part,()=>true)).rejects.toThrow();
});
