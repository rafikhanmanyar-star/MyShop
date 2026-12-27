import {it, expect, vi} from 'vitest'
import {validClosing} from '../../../../../server/shared/validClosing'
import {zSlipHtml} from './zSlip'

// Synthetic, copied from Round 5 Financial/day-3080.json. Never query the shop.
const frozen={"openedAt":"2026-12-21T04:12:06.630Z","closedAt":"2026-12-21T04:12:13.042Z","actual":3080,"stats":{"salesScope":{"ids":[],"top":[{"qty":3,"name":"Breakfast tea","amount":750},{"qty":4,"name":"Garden milk","amount":720}],"count":2,"total":1470,"units":7,"hybrid":1040,"counter":430,"hybridCount":1,"counterCount":1},"totalSales":430,"creditSales":0,"refundCount":0,"bankTransfer":0,"expectedCash":3080,"mobileWallet":0,"cardCollected":0,"cashCollected":430,"closingLayout":2,"drawerRefunds":0,"pettyCashUsed":0,"shiftExpenses":0,"totalItemsSold":2,"averageBillValue":430,"paymentBreakdown":[{"amount":430,"method":"cash"}],"khataCashReceived":0,"riderCashReceived":1000,"riderReceiptCount":2,"totalRefundAmount":0,"totalTransactions":1},"closing":{"actual":3080,"expected":3080,"variance":0,"handedOverTo":null,"varianceReason":null}}
const row={opening_cash:'1650.00',closing_cash_expected:3080,closing_cash_actual:3080,variance_amount:0,z_snapshot_version:1}
const fresh=():any=>JSON.parse(JSON.stringify(frozen))
const day={openingCash:1650,businessDate:'2026-12-20',openedAt:frozen.openedAt,closedAt:frozen.closedAt}
const faults:Record<string,(s:any)=>void>={
 'R7 A cash line':s=>s.paymentBreakdown[0].amount=1,
 'R7 B card instead of cash':s=>s.paymentBreakdown[0].method='card',
 'R7 C empty':s=>s.paymentBreakdown=[],
 'R7 D scope':s=>Object.assign(s.salesScope,{counter:1,total:1041}),
 'R7 E missing layout':s=>{delete s.closingLayout;s.riderCashReceived=100},
 'A missing retained tender':s=>delete s.cashCollected,
 'B rider amount understated':s=>s.riderCashReceived=100,
 'C rider count missing':s=>delete s.riderReceiptCount,
 'D rider amount missing':s=>delete s.riderCashReceived,
 'zero receipts with money':s=>s.riderReceiptCount=0,
 'fractional receipts':s=>s.riderReceiptCount=0.5,
 'missing refunds':s=>delete s.drawerRefunds,
 'missing Khata':s=>delete s.khataCashReceived,
 'missing expenses':s=>delete s.pettyCashUsed,
 'malformed optional count':s=>s.refundCount=-1,
 'non-cent tender':s=>s.cashCollected='430.001',
 'inconsistent sales scope':s=>s.salesScope.counterCount=-1,
 'mixed currencies':s=>s.riderCashReceived='1,000'
}
for(const [name,damage] of Object.entries(faults)){
 it('R6-01 '+name,()=>{
  const z=fresh();damage(z.stats)
  const before=JSON.stringify(z),print=vi.fn()
  for(let n=0;n<2;n++){
   expect.soft(validClosing(z,row)).toBe(false)
   expect.soft(()=>print(zSlipHtml('Lab',day,z))).toThrow(/incomplete|unavailable/i)
  }
  expect.soft(print.mock.calls.length).toBe(0)
  expect(JSON.stringify(z)).toBe(before)
 })
}
it('legacy cash stays visible when other movement fields were not captured',()=>{
 const z={stats:{totalSales:430,totalTransactions:1,cashCollected:430},closing:{actual:430,expected:430,variance:0}}
 const html=zSlipHtml('Lab',{...day,openingCash:0},z)
 expect(html).toMatch(/Cash sales[^\n]+430/)
 expect(html).toContain('Incomplete in saved report')
 expect(html).not.toMatch(/Khata cash received|Cash out \(expenses\)|undefined/)
})
it('signed refunds and corrections, no rider fields, zero and genuine variances',()=>{
 const z=fresh()
 expect(validClosing(z,row)).toBe(true)
 expect(zSlipHtml('Lab',day,z)).toContain('Riders (2)')
 expect(validClosing(z,{...row,opening_cash:1651})).toBe(false)
 delete z.stats.riderCashReceived;delete z.stats.riderReceiptCount
 for(const variance of [-50,0,50])for(const cash of [0,-2.15,3.29]){
  const expected=Number((cash+1.22+2.15-0.03).toFixed(2))
  // A signed cash adjustment must also be present in the retained tender and sales lines.
  Object.assign(z.stats,{totalSales:cash,paymentBreakdown:[{method:'cash',amount:cash}]})
  Object.assign(z.stats.salesScope,{counter:cash,total:1040+cash})
  Object.assign(z.stats,{cashCollected:cash,drawerRefunds:-2.15,pettyCashUsed:0.03,shiftExpenses:0.03,khataCashReceived:1.22,expectedCash:expected})
  z.closing={expected,actual:expected+variance,variance}
  const html=zSlipHtml('Lab',{...day,openingCash:0},z)
  expect(html).not.toMatch(/undefined|Received from Riders/)
  expect(html).toContain(variance===0?'Balanced':variance<0?'Shortage':'Excess')
 }
})
it('R7 aliases, retained split after change, cross-shift refunds, mixed sales and zero',()=>{
 for(const [method,field] of Object.entries({card:'cardCollected',card_collected:'cardCollected',bank:'bankTransfer','bank transfer':'bankTransfer',online:'bankTransfer',mobile:'mobileWallet','mobile wallet':'mobileWallet',credit:'creditSales',khata:'creditSales','khata / credit':'creditSales'})){
  for(const amount of [0,200,430]){
   const z=fresh(), s=z.stats
   s.paymentBreakdown=[{method:'Cash',amount:430-amount},{method,amount}]
   s.cashCollected=430-amount
   s[field]=amount
   s.drawerRefunds=20
   s.refundCount=1
   s.totalRefundAmount=35
   s.expectedCash=3060-amount
   z.closing={actual:s.expectedCash,expected:s.expectedCash,variance:0}
   expect(validClosing(z,undefined,1650)).toBe(true)
   s[field]+=1
   expect(validClosing(z,undefined,1650)).toBe(false)
  }
 }
})

it('legacy classifications reconcile only recorded buckets, including raw cash before historical change handling',()=>{
 const saved=(amount:number,method:string,cash=430)=>({stats:{totalSales:430,totalTransactions:1,cashCollected:cash,paymentBreakdown:[{method,amount}]},closing:{expected:cash,actual:cash,variance:0}})
 for(const s of [saved(1,'cash'),saved(430,'card'),saved(1,'online')])expect(validClosing(s)).toBe(false)
 const empty=saved(430,'cash')
 empty.stats.paymentBreakdown=[]
 expect(validClosing(empty)).toBe(false)
 expect(validClosing(saved(500,'cash',500))).toBe(true)
 expect(validClosing(saved(430,'online'))).toBe(true)
 expect(validClosing(saved(430,'Khata / Credit'))).toBe(true)
 expect(validClosing(saved(430,'online',0))).toBe(true)
})

it('R8 identities and basis of sales, receipts, original returns and mirrors',()=>{
 const z=fresh(),s=z.stats
 z.source='close'
 expect(validClosing(z,row)).toBe(false)
 s.salesScope.ids=['one']
 expect(validClosing(z,row)).toBe(true)
 for(const method of [' card','Card ','\tBANK TRANSFER',' Unknown ','MoBile WALLET\n',' Khata ']){
   s.paymentBreakdown[0].method=method
   expect(validClosing(z,row)).toBe(false)
 }
 s.paymentBreakdown[0].method=' CASH '
 s.refundCount=1
 s.totalRefundAmount=900 // original noncash, no drawer refund
 expect(validClosing(z,row)).toBe(true)
 s.refundCount=0
 expect(validClosing(z,row)).toBe(false)
 s.totalRefundAmount=0
 Object.assign(s.salesScope,{hybrid:0,total:430})
 expect(validClosing(z,row)).toBe(true) // zero-priced invoice
 s.salesScope.ids=['one','one']
 expect(validClosing(z,row)).toBe(false)
})
it('R8 historical rider line is never counter cash, signed mirror remains valid',()=>{
 const z=fresh(),s=z.stats
 delete s.closingLayout;delete s.drawerRefunds;delete s.riderReceiptCount;delete s.salesScope
 s.paymentBreakdown.push({method:'Rider receipts',amount:1000})
 expect(validClosing(z,row)).toBe(true)
 s.riderCashReceived=100
 expect(validClosing(z,row)).toBe(false)
 const m=fresh()
 Object.assign(m.stats,{totalSales:-430,totalTransactions:0,cashCollected:-430,expectedCash:2220,
  paymentBreakdown:[{method:'cash',amount:-430}],corrections:{salesValue:-430}})
 Object.assign(m.stats.salesScope,{counter:-430,counterCount:0,total:610,count:1})
 m.closing={expected:2220,actual:2220,variance:0}
 expect(validClosing(m,undefined,1650)).toBe(true)
})
