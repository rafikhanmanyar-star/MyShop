import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
const env=process.env
assert.equal(env.PGHOST,'127.0.0.1')
assert(+env.PGPORT>=53000 && +env.PGPORT<62500)
assert.match(env.B02_DRILL,/drill-[0-9a-f]{32}$/)
env.MYSHOP_MODE='simple'
env.MYSHOP_EDITION='simple'
env.MYSHOP_HYBRID_ENABLED='true'
env.PGOPTIONS='-c default_transaction_read_only=on -c role=myshop_app -c statement_timeout=5000'
env.DATABASE_URL='postgresql://myshop_admin:'+encodeURIComponent(env.PGPASSWORD)+'@127.0.0.1:'+env.PGPORT+'/myshop_local'
const {getDatabaseService,closeAndResetDatabase,ensureStorageTimezone}=await import('../dist/services/databaseService.js')
const db=getDatabaseService()
const q=(sql,p)=>db.query(sql,p)
const day='2026-12-19'
const fixture=JSON.parse(fs.readFileSync(new URL('./batch02.json',import.meta.url)))
try{
  const [scope]=await q("select current_user as actor,current_setting('transaction_read_only') ro,inet_server_port() port")
  assert.equal(scope.actor,'myshop_app');assert.equal(scope.ro,'on');assert.equal(scope.port,+env.PGPORT)
  await ensureStorageTimezone()
  const [shift]=await q("select * from cashier_shifts where business_date=$1 and status='closed' and is_day",[day])
  const tenant=shift.tenant_id
  const {computeLiveShiftStats,getShiftService}=await import('../dist/services/shiftService.js')
  const {getShopService}=await import('../dist/services/shopService.js')
  const {getAccountingService}=await import('../dist/services/accountingService.js')
  const {getDailyReportService}=await import('../dist/services/dailyReportService.js')
  const {runReportDataQuery}=await import('../dist/services/reporting/reportQueryRunner.js')
  const stored=await getShiftService().getShiftStats(tenant,shift.id)
  assert.equal(stored.totalSales,0);assert.equal(stored.riderCashReceived,1650);assert(!stored.closingLayout)
  console.log('PASS historical snapshot original totals and template')
  const {getDayService}=await import('../dist/services/dayService.js')
  const summary=await getDayService().summary(tenant,day)
  assert(!summary.unreported)
  const stats=await computeLiveShiftStats(db,tenant,shift)
  const sales=stats.salesScope
  assert.equal(sales.total,fixture.final.sales);assert.equal(sales.units,8);assert.equal(sales.count,2);assert.equal(stats.riderReceiptCount,4)
  assert.deepEqual(sales.top.map(r=>[r.qty,r.amount]),[[5,900],[3,750]])
  assert.equal(stats.expectedCash,1650);assert.equal(stats.cashCollected,0)
  console.log('PASS Simple recalculation across actual restored tables',sales.total,sales.count,sales.units,stats.expectedCash)
  const reg=await getShopService().getSales(tenant,{hybridBuyer:true})
  assert.equal(reg.filter(s=>s.customerName).length,2)
  assert.equal((await getShopService().getSales(tenant,{})).filter(s=>s.customerName).length,0)
  assert.equal(reg.reduce((n,r)=>n+Number(r.grandTotal),0),1650)
  console.log('PASS Sales & Returns and restricted buyer projection')
  const acc=getAccountingService(),range={from:day+'T00:00:00+05:00',to:day+'T23:59:59.999+05:00'}
  const origin=await acc.getSalesBySource(tenant,range)
  assert.equal(origin.mobile.totalRevenue,1650);assert.equal(origin.mobile.totalOrders,2);assert.equal(origin.pos.totalOrders,0);assert.equal(origin.mobile.avgOrderValue,825)
  assert.equal(origin.movements.riderHeld,0);assert.equal(origin.movements.handovers,1650);assert.equal(origin.movements.net,1650)
  const trend=await acc.getDailyRevenueTrend(tenant,range)
  assert.equal(trend.pos.length,0);assert.equal(trend.mobile.length,1)
  assert.equal(+trend.mobile[0].revenue,1650);assert.equal(+trend.mobile[0].order_count,2)
  const journals=await acc.getJournalEntriesPage(tenant,{limit:50,offset:0,sourceModule:'Hybrid'})
  assert.equal(journals.total,6);assert.equal(new Set(journals.items.map(r=>r.orderRef)).size,2)
  console.log('PASS origin, ledger, filtered journals',origin.mobile.totalRevenue,origin.mobile.avgOrderValue,origin.movements)
  const daily=await getDailyReportService().getSummary(tenant,day,null)
  assert.equal(daily.netTotalSales,1650);assert.equal(daily.netProfitDaily,960)
  const {getReportingAnalyticsService}=await import('../dist/services/reporting/reportingAnalyticsService.js')
  const executive=await getReportingAnalyticsService().getExecutiveSummary({tenantId:tenant,dateFrom:day,dateTo:day,status:'Completed'})
  assert.equal(executive.kpis.netSales,1650);assert.equal(executive.kpis.orders,2)
  const activity=await getShopService().getDailyActivity(tenant)
  if(activity.date===day) assert.equal(activity.salesToday,2)
  console.log('PASS Dashboard posted sales 1650 and invoice count 2')
  const report=await runReportDataQuery('financial','trial-balance',{tenantId:tenant,dateFrom:day,dateTo:day,offset:0,limit:50})
  assert.deepEqual(report.rows.at(-1).slice(3),[6055,6055,0,0,3715,3715])
  assert.equal(report.rows.find(r=>r[0]==='51001')[7],690)
  assert.equal(report.rows.find(r=>r[0]==='11301')[7],1375)
  assert.equal(report.rows.find(r=>r[0]==='21101')[8],2065)
  assert.equal(report.rows.find(r=>r[0]==='11180')[7],0)
  assert.equal(report.rows.find(r=>r[0]==='11180')[8],0)
  console.log('PASS profit 960, COGS 690, inventory 1375, supplier liability 2065, rider zero, movements 6055 and balances 3715')
  // Read-only projections of a second session, the partial handover and a different counter.
  const simulate=async(mode,select,daySession=true)=>{
    env.MYSHOP_MODE=mode
    return computeLiveShiftStats({query:(sql,p)=>q(select(sql),p)},tenant,{...shift,is_day:daySession})
  }
  const partial=await simulate('simple',sql=>sql.replace('FROM hybrid.receipts WHERE','FROM hybrid.receipts WHERE amount<>54000 AND'))
  assert.equal(partial.expectedCash,1110);assert.equal(partial.salesScope.total,1650)
  assert.equal(partial.salesScope.total-partial.riderCashReceived,540)
  const next=await simulate('simple',sql=>sql.replace('c.id<>x.id','c.id=x.id').replace("c.z_snapshot::jsonb#>'{stats,salesScope,ids}'","(SELECT jsonb_agg(s2.id) FROM shop_sales s2 WHERE s2.tenant_id=x.tenant_id)").replace('FROM hybrid.receipts WHERE','FROM hybrid.receipts WHERE false AND'))
  assert.equal(next.salesScope.total,0);assert.equal(next.expectedCash,0)
  const later=await simulate('simple',sql=>sql.replace("to_char(x.business_date,","to_char(x.business_date+1,").replace('FROM hybrid.receipts WHERE','FROM hybrid.receipts WHERE amount=54000 AND'))
  assert.equal(later.salesScope.total,0);assert.equal(later.expectedCash,540)
  const a=await simulate('network-main',sql=>sql.replace('FROM hybrid.receipts WHERE','FROM hybrid.receipts WHERE amount<>54000 AND'),false)
  const b=await simulate('network-main',sql=>sql.replace('FROM hybrid.receipts WHERE','FROM hybrid.receipts WHERE amount=54000 AND'),false)
  assert.equal(a.totalSales+b.totalSales,0);assert.equal(a.expectedCash,1110);assert.equal(b.expectedCash,540)
  assert.equal((await acc.getSalesBySource(tenant,range)).mobile.totalRevenue,1650)
  console.log('PASS synthetic projections partial 1110/540, same date second session, next-day handover and Network split counters')
  const {ids,...safeScope}=sales
  fs.writeFileSync(path.join(env.B02_QA,'figures.json'),JSON.stringify({stats:{...stats,salesScope:safeScope},closing:{actual:1650,expected:1650,variance:0},stored}))
}finally{await closeAndResetDatabase()}
