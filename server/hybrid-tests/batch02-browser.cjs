const {chromium}=require('playwright'),fs=require('fs'),path=require('path'),assert=require('node:assert/strict')
const dir=process.env.B02_QA
const stats={closingLayout:2,khataCashReceived:0,drawerRefunds:0,totalSales:0,totalTransactions:0,expectedCash:1650,riderCashReceived:1650,riderReceiptCount:4,cashCollected:0,refundCount:0,totalRefundAmount:0,pettyCashUsed:0,paymentBreakdown:[],salesScope:{total:1650,count:2,hybrid:1650,hybridCount:2,counter:0,counterCount:0,units:8,top:[{name:'Garden milk',qty:5,amount:900},{name:'Breakfast tea',qty:3,amount:750}]}}
const fixture=fs.existsSync(path.join(dir,'figures.json'))?JSON.parse(fs.readFileSync(path.join(dir,'figures.json'))):{stats,closing:{actual:1650,expected:1650,variance:0},stored:{totalSales:0,totalTransactions:0,riderCashReceived:1650,paymentBreakdown:[{method:'Rider receipts',amount:1650}]}}
const root=path.resolve('client')
const es=require(path.join(root,'node_modules/esbuild'))
const sources={
'apiClient':'export const apiClient={}',
'shopDataEvents':'export const announceShopDataChanged=()=>{}',
'shiftZSlip':'export const printShiftZ=async()=>({ok:true})',
'AuthContext':"export const useAuth=()=>({user:{role:'admin'},tenant:{name:'MyShop · Synthetic Store'}})",
'ShiftsContext':"export const useShifts=()=>({refreshCurrentShift:async()=>{}})",
'reachability':"export const useSaveBlocked=()=>null",
'ExpenseFormModal':"export default function Expense(){return null}",
'usePrinterSlot':'export const usePrinterSlot=()=>null',
'ShopTimezoneContext':"const todayYmd=()=>'2026-12-19';export const useShopTimezone=()=>({todayYmd,timezone:'Asia/Karachi'})",
'SyncIssues':'export default function Issues(){return null}',
'LegacyBrowserChanges':'export default function Changes(){return null}',
'edition':"export const EDITION=window.network?'network':'simple';export const MODE='standalone',hasFeature=()=>false;export const getSetupStatus=()=>({})",
'printDocument':"export const printDocument=async html=>{window.prints++;window.output=html;return window.outcome}",
'shopApi':`const today='2026-12-19',day={id:'screen-fixture',status:'open',businessDate:today,openedByName:'Test Owner',openedAt:'2026-12-19T07:48:50+05:00',openingCash:0},steps={print:null,backup:null}
export const dataApi={backups:{status:async()=>({state:'ok',last:{kind:steps.backup?'automatic':'manual'},ageHours:steps.backup?0:3})}}
export const accountingApi={dailyReportSummary:async()=>({netTotalSales:1650}),getDailyTrend:async()=>({pos:[],mobile:[{order_count:'2'}]})}
export const dayApi={
 current:async()=>({today,day:day.status==='open'?day:null,canControl:true,openShifts:[]}),
 summary:async()=>({today,date:today,days:[{day:{...day},stats:window.f.stats,topItems:window.f.stats.salesScope.top,cashOut:[],transfersAfterClose:[],steps:{...steps}}]}),
 close:async({countedCash})=>{if(window.closedCount++)throw Error('double close');Object.assign(day,{status:'closed',closedAt:'2026-12-19T11:01:39+05:00',closingCounted:countedCash,variance:countedCash-1650});return {day:{...day}}},
 z:async()=>window.f,
 backup:async()=>steps.backup={ok:!window.failBackup,detail:window.failBackup?'Test failure':'Verified'},
 recordPrint:async(id,ok,detail)=>{if(window.failRecord)throw Error('Not saved');steps.print={ok,detail}}
}
export const shopApi={getPosSettings:async()=>({})}
export const shiftsApi={getHandoverRecipients:async()=>[],close:async()=>{window.closedCount++}}
`};
async function main(){
const bundle=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
import React from 'react'
import {createRoot} from 'react-dom/client'
import {MemoryRouter} from 'react-router-dom'
import Status from './src/components/shell/StatusBar'
import Day from './src/components/shop/day/DaySummaryPage'
import Terminal from './src/components/shop/cashier/TerminalCloseModal'
import {zSlipHtml,cashDifference} from './src/components/shop/day/zSlip'
import {printHybridDocument} from './src/services/hybridDocuments'
window.closedCount=window.prints=window.refreshes=0
window.outcome={ok:false,needsConfirm:true}
window.addEventListener('myshop:backup-updated',()=>window.refreshes++)
window.renderSlip=(z,title)=>zSlipHtml('MyShop · Synthetic Store',{businessDate:'2026-12-19',openedAt:'2026-12-19T07:48:50+05:00',closedAt:'2026-12-19T11:01:39+05:00',openingCash:0},z,title)
window.cashDifference=cashDifference
window.challan=printHybridDocument
createRoot(document.getElementById('root')).render(<MemoryRouter><Status connection={{ok:true,label:'Connected'}} onShortcuts={()=>{}}/>{window.network?<Terminal shiftId="fixture" stats={{...window.f.stats,opening_cash:0}} onClose={()=>{}} onSuccess={()=>{}}/>:<Day/>}</MemoryRouter>)
`},plugins:[{name:'fixtures',setup(b){
b.onResolve({filter:/.*/},args=>{const name=args.path.split('/').at(-1);if(name in sources)return {path:name,namespace:'mock'}})
b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:sources[a.path]}))
}}]})
const css=fs.readFileSync(path.join(root,'dist-standalone/assets',fs.readdirSync(path.join(root,'dist-standalone/assets')).find(f=>/^index-.*css$/.test(f))),'utf8')
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--disable-background-networking','--no-first-run','--disable-sync']})
try{
 const page=await browser.newPage({viewport:{width:1200,height:960},timezoneId:'Asia/Karachi'})
 page.setDefaultTimeout(4500)
 page.on('pageerror',e=>console.log('JS error',e.message.slice(0,110)))
 await page.route('**/*',r=>r.request().isNavigationRequest()?r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}):r.abort())
 const load=async(network=false)=>{
  await page.goto('http://127.0.0.1:1'.replace(':1',':39120'))
  await page.evaluate(({fixture,network})=>{sessionStorage.clear();window.f=fixture;window.network=network},{fixture,network})
  await page.addStyleTag({content:css})
  await page.addScriptTag({content:bundle.outputFiles[0].text})
 }
 const btn=name=>page.getByRole('button',{name,exact:true}).last()
 const shot=async name=>page.screenshot({path:path.join(dir,name+'.png'),fullPage:true})
 const click=async name=>btn(name).click()
 await load()
 await page.getByText(/Hybrid sales/).first().waitFor()
 await page.getByText('Today: 2 sales · Rs 1,650').waitFor()
 await page.getByText('Last backup: 3 h ago · manual').waitFor()
 await shot('Simple-Day-Summary')
 for(const partial of [{expected:1650},{expected:1650,actual:null,variance:0},{expected:1650,actual:0,variance:0}]){
  await assert.rejects(page.evaluate(closing=>window.renderSlip({stats:window.f.stats,closing}),partial),/unavailable or incomplete/)
 }
 console.log('PASS missing, null and contradictory counts refused before rendering')
 await assert.rejects(page.evaluate(()=>window.renderSlip({stats:{totalSales:0,totalTransactions:0,riderCashReceived:1650},closing:window.f.closing})),/unavailable or incomplete/)
 await assert.rejects(page.evaluate(()=>window.renderSlip({stats:{...window.f.stats,refundCount:undefined},closing:window.f.closing})),/unavailable or incomplete/)
 console.log('PASS stripped rider breakdown and missing layout 2 refund count refused')
 const reports=await page.evaluate(()=>[window.renderSlip(window.f),window.renderSlip({stats:window.f.stored,closing:window.f.closing}),window.renderSlip({stats:{...window.f.stats,salesScope:undefined},closing:window.f.closing},'Daily Closing Report · Counter shift')])
 assert(reports[1].includes('Z-slip')&&!reports[1].includes('Daily Closing Report'))
 for(const i of [0,2]){
  assert(reports[i].includes('Cash Received from Riders')&&reports[i].includes('Cash Shortage / Excess'))
  const print=await browser.newPage({viewport:{width:303,height:720},deviceScaleFactor:2})
  await print.setContent(reports[i])
  assert(await print.evaluate(()=>document.documentElement.scrollWidth<=304))
  const out=path.join(dir,i===0?'Daily-Closing-Report':'Network-Counter-Report')
  await print.screenshot({path:out+'.png',fullPage:true})
  await print.pdf({path:out+'.pdf',width:'80mm',height:'195mm',printBackground:true})
  await print.close()
 }
 console.log('PASS historical template, Simple and Network 80 mm digital reports')
 await click('Close Business Day')
 const input=page.getByLabel(/Actual Cash in Drawer/).first()
 for(const [amount,title] of [[1600,'Shortage'],[1700,'Excess'],[1650,'Balanced']]){
   await input.fill(String(amount))
   const label=await page.evaluate(n=>window.cashDifference(n-1650),amount)
   assert(label.includes(title));await page.getByText(label,{exact:true}).first().waitFor()
   if(amount!==1650)assert(label.includes('50'))
   await shot('Count-'+amount)
 }
 await click('Close Business Day')
 await btn('Yes').waitFor()
 await click('Done')
 await btn('Yes').waitFor()
 assert.equal(await page.evaluate(()=>sessionStorage.getItem('closing-print:screen-fixture')),'pending')
 await click('Yes')
 await page.waitForFunction(()=>!sessionStorage.getItem('closing-print:screen-fixture'))
 await page.getByText(/Daily Closing Report confirmed/).waitFor()
 await page.getByText('Last backup: 1 min ago · automatic').waitFor()
 console.log('PASS Simple footer two invoices 1650 across channels and backup age and category refresh')
 await shot('Close-confirmed')
 assert.equal(await page.evaluate(()=>window.refreshes),1)
 await click('Print Closing Report (80 mm)');await click('No')
 await page.getByText(/Daily Closing Report · not printed/).waitFor()
 await page.evaluate(()=>window.outcome={ok:false,reason:'Printer disconnected'})
 await click('Print Closing Report (80 mm)')
 await page.getByText(/Printer disconnected/).first().waitFor()
 await page.evaluate(()=>window.outcome={ok:true,printer:'Test'})
 await click('Print Closing Report (80 mm)')
 await page.getByText(/Sent to Test/).waitFor()
 assert.equal(await page.evaluate(()=>window.closedCount),1)
 console.log('PASS difference 0, shortage 50, excess 50, Done before acknowledgement, Yes/No, error, retry, exactly one close')
 const key='abc12345-1111-4444-8888-12345678ffff',oid='00339911-3333-4444-8888-777777777777'
 const sample={id:oid,destination:'Synthetic address',contact:{riders:[{id:'r',name:'Synthetic Rider'}],name:'Synthetic Buyer',phone:'Test contact'},
  dispatch:{ticket:{invoice:'HI-'+key,challan:'HC-'+key,picked:1797656400000,businessDate:'2026-12-19'},proof:{collected:104000},rider:'r'},
  subtotal:104000,items:[{name:'Garden milk',price:'180',qty:'3',unit:'pack',amount:54000},{name:'Breakfast tea',price:'250',qty:'2',unit:'box',amount:50000}]}
 const expectedQR=await require(path.join(root,'node_modules/qrcode')).toDataURL(oid,{width:256,margin:4})
 for(const final of [false,true]){
  const html=await page.evaluate(async ({sample,final})=>{await window.challan(sample,final);return window.output},{sample,final})
  for(const width of [303,794]){
   const preview=await browser.newPage({viewport:{width,height:590}})
   await preview.setContent(html)
   assert(await preview.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&document.images[0].naturalWidth===256))
   assert(await preview.evaluate(async expected=>{
     const other=new Image();other.src=expected;await other.decode()
     const ctx=document.createElement('canvas');ctx.width=ctx.height=256
     const c=ctx.getContext('2d'),bits=i=>{c.drawImage(i,0,0);return c.getImageData(0,0,256,256).data}
     const a=bits(other),b=bits(document.images[0])
     return a.every((n,k)=>b[k]===n)
   },expectedQR))
   const body=await preview.locator('body').innerText()
   assert(body.includes((final?'HI-':'HC-')+key)&&body.includes('abc12345…ffff'))
   assert.equal(body.includes('Test contact'),!final)
   assert(body.includes(final?'Collected':'COD · Collect'))
   const out=path.join(dir,(final?'Invoice-':'Challan-')+(width===303?'80mm':'A4'))
   await preview.screenshot({path:out+'.png',fullPage:true})
   await preview.pdf({path:out+'.pdf',...(width===303?{width:'80mm',height:'180mm'}:{format:'A4'})})
   await preview.close()
  }
 }
 console.log('PASS challan and final invoice A4 and 80 mm, full and compact ID, authorized contact, QR payload image, COD and print layout')
 await page.setViewportSize({width:560,height:860})
 await load(true)
 await btn('Close Counter Shift').waitFor()
 for(const n of [1600,1700,1650]){
   await page.getByRole('spinbutton').first().fill(String(n))
   if(n!==1650)await page.getByText(n<1650?/50.00.*Shortage/:/50.00.*Excess/).waitFor()
 }
 await shot('Network-Close-Counter')
 console.log('PASS Network narrow count and per-counter action')
 const theme=await browser.newPage({viewport:{width:390,height:255}})
 await theme.route('**/*',r=>r.abort())
 await theme.setContent('<main style="padding:16px"><label>Delivery address<input class="input" placeholder="Street" value="Synthetic address"></label><label>Instructions<textarea class="input" placeholder="Add instructions"></textarea></label><button class="btn btn-outline">Select location</button></main>')
 const assets=path.resolve('mobile/dist/assets')
 await theme.addStyleTag({path:path.join(assets,fs.readdirSync(assets).find(n=>/^index-.*css$/.test(n)))})
 await theme.keyboard.press('Tab')
 for(const mode of ['light','dark']){
   await theme.evaluate(m=>document.documentElement.setAttribute('data-theme',m),mode)
   const ratio=await theme.locator('input').evaluate(el=>{
     const luminance=rgb=>rgb.match(/\d+/g).slice(0,3).map(Number).map(x=>x/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((a,b,i)=>a+b*[.2126,.7152,.0722][i],0)
     const c=getComputedStyle(el),x=luminance(c.color),y=luminance(c.backgroundColor)
     return [(Math.max(x,y)+.05)/(Math.min(x,y)+.05),c.outlineWidth]
   })
   console.log('Form',mode,ratio)
   assert(ratio[0]>=4.5 && parseInt(ratio[1])>=2)
   await theme.screenshot({path:path.join(dir,'Form-'+mode+'.png')})
 }
 console.log('PASS actual Customer stylesheet text contrast and keyboard focus on form fixtures')
}finally{await browser.close()}
}
main().catch(e=>{console.error(e.message.substring(0,650),e.stack.split('\n').slice(-2));process.exitCode=1})
