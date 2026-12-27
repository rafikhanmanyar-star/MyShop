import {it,vi,expect,afterEach} from 'vitest';
import {dispatchReport} from '../services/reporting/dispatchReport.js';
import {runReportDataQuery} from '../services/reporting/reportQueryRunner.js';

const h=vi.hoisted(()=>({query:vi.fn(),stats:vi.fn()}));
vi.mock('../services/databaseService.js',()=>({getDatabaseService:()=>({query:h.query,getType:()=>'postgres'}),ensureStorageTimezone:async()=>{}}));
vi.mock('../services/shiftService.js',()=>({getShiftService:()=>({getShiftStats:h.stats})}));
vi.mock('../utils/shopTimezone.js',async(importOriginal)=>({...await importOriginal<object>(),resolveTenantTimezone:async()=> 'Asia/Karachi'}));
const params={tenantId:'synthetic',dateFrom:'2026-12-19',dateTo:'2026-12-19',offset:0,limit:500};
afterEach(()=>{vi.useRealTimers();vi.clearAllMocks()});
it('R5-04 live cash must not appear on an earlier day of a continuing shift',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-19T20:00:00Z'));
  h.query.mockImplementation(async()=>[{id:'x',opened:'2026-12-19 16:07:49',opening_cash:1650,status:'open',cashier:'test'}]);
  h.stats.mockResolvedValue({expectedCash:2080});
  const read=(date:string)=>runReportDataQuery('cash_shift','interim-shift-report-x-report',{...params,dateFrom:date,dateTo:date});
  for(const date of ['2026-12-19','2026-12-18','2026-12-21'])expect((await read(date)).rows).toEqual([]);
  expect(h.stats).not.toHaveBeenCalled();
  const x=await read('2026-12-20');
  expect(x.rows[0].slice(4,8)).toEqual([2080,'Uncounted','Uncounted','open']);
  expect(JSON.stringify(x)).toMatch(/live/i);
  h.stats.mockRejectedValueOnce(Error('read failed'));
  await expect(read('2026-12-20')).rejects.toThrow();
});
it('R5-05 full receipt precision is preserved for ascending sort and export',async()=>{
  h.query.mockImplementation(async(sql:string)=>['410','200'].map((v,i)=>({id:'test',kind:'Handover',handed:+v*100,occurred:'2026-12-19 10:00:00'+(sql.includes('SS.US')?i?'.011001':'.011002':'')})));
  const data=await dispatchReport('delivery-activity',params,'a','b','Asia/Karachi');
  expect([...data.rows].sort((a,b)=>String(a[0]).localeCompare(String(b[0]))).map(r=>r[7])).toEqual([200,410]);
});
