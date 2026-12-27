const fs=require('fs'),path=require('path'),{chromium}=require('playwright'),assert=require('node:assert/strict')
const root=path.resolve('client'),out=process.env.B02_QA,es=require(path.join(root,'node_modules/esbuild'))
async function main(){
 const css=fs.readdirSync(path.join(root,'dist-standalone/assets')).filter(f=>/^index-.*css$/.test(f)).map(f=>fs.readFileSync(path.join(root,'dist-standalone/assets',f),'utf8')).join('\n')
 const mocks={
  AuthContext:"export const useAuth=()=>({tenant:{name:'Synthetic store'}})",
  AccountingContext:"export const useAccounting=()=>window.fixture",
  printDocument:"export const printDocument=async()=>{throw Error('Hardware forbidden')}"
 }
 const bundle=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',outdir:'tmp',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
 import React from 'react'
 import {createRoot} from 'react-dom/client'
 import Statements from './src/components/shop/accounting/FinancialStatements'
 import {zSlipHtml} from './src/components/shop/day/zSlip'
 window.slip=zSlipHtml;
 createRoot(document.getElementById('root')).render(<Statements/>)
 `},plugins:[{name:'mocks',setup(b){
 b.onResolve({filter:/.*/},args=>{const name=args.path.split('/').at(-1);if(name in mocks)return {path:name,namespace:'mock'}})
 b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}))
 }}]})
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--disable-background-networking','--no-first-run','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND']})
 try{
 const p=await browser.newPage({viewport:{width:1200,height:1350},timezoneId:'Asia/Karachi'})
 await p.route('**/*',r=>r.abort())
 p.setDefaultTimeout(5000)
 p.on('pageerror',e=>console.log('Page error',e.message.slice(0,100)))
 const data={totalRevenue:3120,totalExpenses:1320,totalCOGS:1320,grossProfit:1800,netMargin:57.69,netProfit:1800,totalAssets:3865,totalLiabilities:2065,totalEquity:0,receivablesTotal:0,customerAdvances:0,inventoryEquityAdjustment:0,salesBySource:{pos:{totalRevenue:430},mobile:{totalRevenue:2690,netRevenue:2690}},accounts:[
 ['Income','41001','Retail sales',3120],['Income','41900','Unused income',0],['Expense','51001','Cost of goods sold',1320],['Expense','81006','Unused expense',0],
 ['Asset','11101','Cash on hand',3080],['Asset','11180','Rider custody',0,2650,2650],['Asset','11181','COD under review',40],['Asset','11301','Stock',745],['Asset','11102','Unused bank',0],['Liability','21101','Trade payables',2065],['Equity','31001','Opening equity',0]
 ].map(([type,code,name,balance,totalDebit=0,totalCredit=0])=>({type,id:code,code,name,balance,totalDebit,totalCredit}))}
 await p.setContent('<div id="root"></div>')
 await p.evaluate(d=>{window.fixture=d;window.print=()=>window.called=true},data)
 await p.addStyleTag({content:css})
 await p.addScriptTag({content:bundle.outputFiles[0].text})
 for(const [label,key] of [['Profit & Loss','pl'],['Balance Sheet','bs']]){
   await p.getByText(label,{exact:true}).click()
   for(const variant of ['full','filtered']){
     if(variant==='filtered')await p.getByRole('checkbox').check()
     const text=await p.locator('.financial-print').innerText()
     assert.equal(text.includes('Unused'),variant==='full')
     assert.ok(text.includes('1,800'))
     if(key==='pl')assert.ok(text.includes('2,690')&&text.includes('430'))
     if(key==='bs'){assert.ok(text.includes('3,865'));assert.ok(text.includes('Rider custody'))}
     await p.getByText('Print PDF').click()
     assert.ok(await p.evaluate(()=>window.called))
     await p.screenshot({path:path.join(out,key+'-'+variant+'.png'),fullPage:true})
     await p.pdf({path:path.join(out,key+'-'+variant+'.pdf'),format:'A4',margin:{top:'8mm',bottom:'8mm'}})
   }
 }
 for(const n of [1,2]){
   const early=n===1,actual=early?1650:3080;
   const real=process.env.R2_CONTINUOUS?JSON.parse(fs.readFileSync(process.env.R2_CONTINUOUS+'-'+actual+'.json','utf8')):null
   const snapshot=real??{stats:{closingLayout:2,totalSales:early?0:430,totalTransactions:early?0:1,khataCashReceived:0,drawerRefunds:0,expectedCash:actual,riderCashReceived:early?1650:1000,riderReceiptCount:early?4:2,cashCollected:early?0:430,refundCount:0,totalRefundAmount:0,pettyCashUsed:0,paymentBreakdown:early?[]:[{method:'Cash',amount:430}],salesScope:{total:early?1650:1470,count:2,hybrid:early?1650:1040,hybridCount:early?2:1,counter:early?0:430,counterCount:early?0:1,units:early?8:7}},closing:{actual,expected:actual,variance:0}}
   const recorded=real??(process.env.R2_CLOSE?JSON.parse(fs.readFileSync(process.env.R2_CLOSE,'utf8')):null);
   const day=early&&!real?{businessDate:'2026-12-19',openingCash:0,openedAt:'2026-12-19T07:48:50+05:00',closedAt:'2026-12-19T11:01:39+05:00'}:
     {businessDate:recorded?new Date(recorded.openedAt).toLocaleDateString('en-CA',{timeZone:'Asia/Karachi'}):'2026-12-19',openingCash:early?0:1650,openedAt:recorded?.openedAt??'2026-12-19T16:07:49+05:00',closedAt:recorded?.closedAt??null};
   if(real)assert.equal(real.stats.salesScope.total,early?1650:1470)
   if(!early&&recorded)assert.equal(+recorded.actual,actual);
   const html=await p.evaluate(({day,snapshot,n})=>window.slip('SYNTHETIC TEST · SESSION '+n,day,snapshot),{day,snapshot,n})
   const slip=await browser.newPage({timezoneId:'Asia/Karachi',viewport:{width:312,height:660}})
   await slip.setContent(html)
   const text=await slip.locator('body').innerText()
   assert.ok(text.includes('Daily Closing Report')&&text.includes('Balanced')&&text.includes(actual.toLocaleString('en-US')))
   if(day.closedAt)assert(text.includes('Closed '+await slip.evaluate(d=>new Date(d).toLocaleString(),day.closedAt)));
   else assert(text.includes('Closing time unavailable'));
   await slip.pdf({path:path.join(out,'fixture-closing-'+n+'.pdf'),width:'80mm',height:'190mm'})
   await slip.screenshot({path:path.join(out,'fixture-closing-'+n+'.png'),fullPage:true})
   await slip.close()
 }
 console.log('PASS simulated statement views and print invocation, 4 PDF comparisons, 2 synthetic closing PDFs')
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
