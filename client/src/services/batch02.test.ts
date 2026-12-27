import {describe,it,expect,vi} from 'vitest'
import {cashDifference,zSlipHtml} from '../components/shop/day/zSlip'
import {normalizeSource} from '../components/shop/accounting/ledger/SourceBadge'
import {tenderGroup} from '../components/shop/accounting/simple/moneyData'
import {orderTimeline} from './hybridOrderCenter'
import {liveFix} from '../../../mobile/src/components/DeliveryMap'
vi.mock('./apiClient',()=>({apiClient:{}}))
vi.mock('./shopApi',()=>({}))
vi.mock('./reportsApi',()=>({}))
vi.mock('./printer/printDocument',()=>({printDocument:vi.fn()}))
const day={businessDate:'2026-12-19',openingCash:0,openedAt:'2026-12-19',closedAt:'2026-12-19'}
describe('Batch 02',()=>{
 it.each([[1650,'Balanced'],[1600,'Shortage'],[1700,'Excess']] as const)('shows counted %s and direction',(n,t)=>{
   expect(cashDifference(n-1650)).toContain(t)
   if(n!==1650)expect(cashDifference(n-1650)).toContain('50')
 })
 it.each([1110,1650])('keeps 1650 sales when handovers total %i',amount=>{
   const report=zSlipHtml('Synthetic',day,{stats:{closingLayout:2,totalSales:0,totalTransactions:0,salesScope:{counter:0,counterCount:0,hybrid:1650,hybridCount:2,count:2,total:1650,units:8},
    cashCollected:0,khataCashReceived:0,drawerRefunds:0,expectedCash:amount,pettyCashUsed:0,refundCount:0,totalRefundAmount:0,paymentBreakdown:[],riderCashReceived:amount,riderReceiptCount:amount===1110?3:4},closing:{actual:amount,expected:amount,variance:0}})
   expect(report).toContain('Daily Closing Report')
   expect(report).toMatch(/Hybrid sales \(2\).*1,650/)
   expect(report).toContain('Actual Cash in Drawer')
   expect(report).toContain('Cash Shortage / Excess')
   expect(report).toContain('Cash Received from Riders ('+(amount===1110?3:4)+')')
   expect(report).not.toContain('3,300')
 })
 it('keeps the old reporting vocabulary for historical snapshots',()=>{
   const html=zSlipHtml('Historical',day,{stats:{totalSales:0,totalTransactions:0,riderCashReceived:1650,paymentBreakdown:[{method:'Rider receipts',amount:1650}]},closing:{expected:1650,actual:1650,variance:0}})
   expect(html).toContain('Z-slip');expect(html).toContain('Rider cash received')
   expect(html).not.toContain('Daily Closing Report')
 })
 it('refuses an incomplete legacy rider handover even with matching headline totals',()=>{
   expect(()=>zSlipHtml('Historical',day,{stats:{totalSales:0,totalTransactions:0,riderCashReceived:1650},
     closing:{expected:1650,actual:1650,variance:0}})).toThrow(/incomplete/)
 })
 it.each([1110,1650])('refuses missing refund count on layout 2 at %i',amount=>{
   const stats={closingLayout:2,totalSales:0,totalTransactions:0,salesScope:{counter:0,counterCount:0,hybrid:1650,hybridCount:2,count:2,total:1650,units:8},
     cashCollected:0,khataCashReceived:0,drawerRefunds:0,expectedCash:amount,pettyCashUsed:0,totalRefundAmount:0,paymentBreakdown:[],riderCashReceived:amount,riderReceiptCount:amount===1110?3:4}
   expect(()=>zSlipHtml('Synthetic',day,{stats,closing:{actual:amount,expected:amount,variance:0}})).toThrow(/incomplete/)
 })
 it('classifies Hybrid and preserves native tender classifications',()=>{
   expect(normalizeSource('Hybrid')).toBe('HYBRID')
   expect(tenderGroup('Hybrid COD')).toBe('hybrid')
   expect(tenderGroup('COD')).toBe('cash')
   expect(tenderGroup('Split')).toBe('split')
 })
 it('orders recorded events and omits missing stages',()=>{
   const timeline=(ticket:any)=>orderTimeline({dispatch:{ticket}} as any).map(e=>e.label)
   expect(timeline({assignedAt:1,acceptedAt:2,picked:3,onWay:4,arrived:5,delivered:6})).toEqual(['Rider assigned','Rider accepted','Pickup','On the way','Arrived','Delivered'])
   expect(timeline({picked:3,delivered:6})).toEqual(['Pickup','Delivered'])
 })
 it('drops stale, future and invalid rider locations',()=>{
   const pos={at:10,lng:73,lat:33}
   expect(liveFix(pos,60009)).toBe(true)
   for(const n of [0,60010,70000])expect(liveFix(pos,n)).toBe(false)
   expect(liveFix({...pos,lat:91},20)).toBe(false)
 })
})
