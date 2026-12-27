import {it,expect,vi} from 'vitest'
import {loadExpenseRows} from './moneyData'
import {monthRange} from './month'
const list=vi.hoisted(()=>vi.fn())
vi.mock('../../../../services/shopApi',()=>({expensesApi:{list}}))
vi.mock('../../../../services/reportsApi',()=>({reportsApi:{}}))
const month=monthRange('2026-12')
it.each([0,1,499,500,501,5001])('loads the complete monthly expense register in bounded requests for %i',async total=>{
  const rows=Array.from({length:total},(_,i)=>({id:'E'+i,expense_date:'2026-12-19',amount:5}))
  list.mockReset().mockImplementation(({offset=0,limit})=>Promise.resolve({rows:rows.slice(offset,offset+limit),total}))
  const result=await loadExpenseRows(month,'category')
  expect(result.rows.map(x=>x.id)).toEqual(rows.map(x=>x.id))
  expect(list).toHaveBeenCalledTimes(Math.max(1,Math.ceil(total/500)))
  list.mock.calls.forEach(([p],i)=>expect(p).toEqual({categoryId:'category',fromDate:'2026-12-01',toDate:'2026-12-31',offset:i*500,limit:500}))
})
it.each(['truncated','duplicate','drift','denied'])('fails closed on %s second read',async kind=>{
  list.mockReset().mockResolvedValueOnce({rows:Array.from({length:500},(_,i)=>({id:'E'+i})),total:501})
  if(kind==='denied')list.mockRejectedValueOnce(Error('Forbidden'))
  else list.mockResolvedValueOnce({rows:kind==='truncated'?[]:[{id:kind==='duplicate'?'E1':'E500'}],total:kind==='drift'?502:501})
  await expect(loadExpenseRows(month,null)).rejects.toThrow()
})
it('maps current service fields and preserves historical expense row shapes',async()=>{
  const prior={id:'prior',expense_date:'2026-12-19',category_name:'Rent',payment_account_name:'HBL'}
  const now={id:'now',expenseDate:'2026-12-20',categoryName:'Rent',paymentAccountName:'HBL',payeeName:'Lab',correctionStatus:'reversal'}
  list.mockResolvedValueOnce({rows:[prior,now],total:2})
  const {rows}=await loadExpenseRows(month,null)
  expect(rows[0]).toMatchObject(prior)
  expect(rows[1]).toMatchObject({expense_date:'2026-12-20',category_name:'Rent',payment_account_name:'HBL',payee_name:'Lab',correction_status:'reversal'})
})
