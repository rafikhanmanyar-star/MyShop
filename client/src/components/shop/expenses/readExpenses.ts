import { expensesApi } from '../../../services/shopApi'

const PAGE_SIZE=500

// Never present an incomplete projection as a complete accounting register.
export async function readExpenses(filters:Parameters<typeof expensesApi.list>[0], current=()=>true) {
  const rows:any[]=[], seen=new Set<string>()
  let total:number|undefined
  do {
    const page=await expensesApi.list({...filters,offset:rows.length,limit:PAGE_SIZE})
    if(!current())throw Error('Expense selection changed')
    const next=Array.isArray(page)?{rows:page,total:page.length}:page
    if(!next||!Array.isArray(next.rows)||!Number.isSafeInteger(next.total)||next.total<0||
      (total!==undefined && total!==next.total)||next.rows.length!==Math.min(PAGE_SIZE,next.total-rows.length))
      throw Error('Incomplete expense list')
    total=next.total
    for(const row of next.rows){
      if(!row.id||seen.has(row.id))throw Error('Repeated expense')
      seen.add(row.id)
      rows.push(row)
    }
  }while(rows.length<total!)
  return {rows,total:rows.length}
}
