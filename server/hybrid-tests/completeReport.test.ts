import {canDownloadReport} from '../services/reporting/reportPermissions.js';
import {it,expect} from 'vitest';
import {completeReport} from '../shared/completeReport.js';
import {resultToCsv} from '../services/reporting/reportQueryRunner.js';
it('exports a matching row past the old server limit and stops at the last batch',async()=>{
  const offsets:number[]=[];
  const table=await completeReport('receipt-register',500,async offset=>{
    offsets.push(offset);
    const rows=Array.from({length:Math.min(500,5001-offset)},(_,i)=>[offset+i,'a,"b"']);
    return {columns:['n','label'],rows,total:rows.length};
  });
  expect(offsets).toHaveLength(11);
  expect(table.total).toBe(5001);
  expect(resultToCsv(table)).toContain('5000,"a,""b"""');
});
it('does not treat notices as rows, nor errors as emptiness',async()=>{
  const response=(name:string)=>async()=>({columns:[name],rows:[['message']],total:1});
  expect((await completeReport('abc',500,response('Notice'))).total).toBe(0);
  await expect(completeReport('abc',500,response('Error'))).rejects.toThrow('message');
});
it('rechecks branch and buyer visibility for queued downloads after an access change',()=>{
  const job={branchId:'a',hybridBuyer:true};
  expect(canDownloadReport(job,'admin','a')).toBe(true);
  expect(canDownloadReport(JSON.stringify(job),'accountant','a')).toBe(false);
  expect(canDownloadReport(job,'admin','b')).toBe(false);
  expect(canDownloadReport({},'accountant','a')).toBe(false);
  expect(canDownloadReport({...job,hybridBuyer:false},'accountant','a')).toBe(true);
  expect(canDownloadReport(job,'pos_cashier')).toBe(false);
  expect(canDownloadReport('invalid','admin')).toBe(false);
});
