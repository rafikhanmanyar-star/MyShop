const {chromium}=require('playwright'),path=require('path'),fs=require('fs'),assert=require('node:assert/strict')
const root=path.resolve('mobile'),es=require(path.join(root,'node_modules/esbuild'))
async function run(){
 const stubs={
  AppContext:'export const useApp=()=>({state:{isLoggedIn:true},showToast:t=>window.message=t})',
  CachedImage:'export default ()=>null',
  api:`export const getFullImageUrl=x=>x,feedbackApi={submit:async d=>{window.sent=(window.sent||[]).concat(d)}},customerApi={getBudgets:async()=>[],getBudgetSuggestions:async()=>{if(window.historyFail)throw Error('offline');return {suggestions:[]}},getBudgetAlerts:async()=>({alerts:[]}),getBudgetSummary:async()=>{if(window.readFail)throw Error('offline');return null},createBudget:async data=>{if(!window.allow)throw Error('fixture declined');window.saved=data}},
     publicApi={getCategories:async()=>[],getProducts:async()=>({items:[{id:'p',name:'Last pack',price:90,stock:1,unit:'pack'},{id:'m',name:'Garden milk',price:180,stock:3,unit:'litre'}]})},getProductImagePath=()=>null`
 }
 const b=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},stdin:{loader:'tsx',resolveDir:root,contents:`
 import {createRoot} from 'react-dom/client'
 import {createBrowserRouter,RouterProvider,Routes,Route} from 'react-router-dom'
 import Install from './src/components/PWAInstallPrompt'
 import Notifications from './src/pages/NotificationsPage'
 import Feedback from './src/pages/FeedbackPage'
 import Dashboard from './src/pages/BudgetDashboard'
 import Plan from './src/pages/BudgetCreation'
 import * as inbox from './src/services/customerNotifications'
 import {saveMobileSession} from './src/services/mobileSession'
 import {canPlaceVoice, rememberShop} from './src/services/channel'
 import {budgetHistory} from './src/services/budgetHistory'
 const shop=location.pathname.split('/')[1]
 rememberShop(shop,{id:shop,fulfillment:'hybrid'})
 saveMobileSession(shop,{customerId:new URLSearchParams(location.search).get('buyer'),tenantId:shop,token:'fixture'})
 Object.assign(window,{inbox,canPlaceVoice,budgetHistory})
 createRoot(document.getElementById('root')).render(<RouterProvider router={createBrowserRouter([{path:'*',element:<><Install/><Routes><Route path="/:shopSlug/budget" element={<Dashboard/>}/><Route path="/:shopSlug/budget/create" element={<Plan/>}/><Route path="/:shopSlug/inbox" element={<Notifications/>}/><Route path="/:shopSlug/orders/:id" element={<p>Order fixture</p>}/><Route path="/:shopSlug/feedback" element={<Feedback/>}/><Route path="/:shop/unused" element={null}/><Route path="/:shopSlug/create" element={<Plan/>}/></Routes></>}])}/>)
 `},plugins:[{name:'stubs',setup(x){
  x.onResolve({filter:/\/(api|AppContext|CachedImage)$/},a=>({path:path.basename(a.path),namespace:'fixture'}))
  x.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path]}))
 }}]})
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true})
 try{
 const p=await browser.newPage({viewport:{width:390,height:840}})
 p.setDefaultTimeout(4000)
 p.on('pageerror',e=>console.error(e.message))
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}))
 const open=async (buyer='one',month=12,shop='s',readFail=false)=>{
   await p.goto('http://localhost/'+shop+'/create?mode=manual&year=2026&month='+month+'&buyer='+buyer)
   await p.evaluate(f=>{window.readFail=f},readFail)
   await p.addStyleTag({content:fs.readFileSync(path.join(root,'src/index.css'),'utf8')})
   await p.addScriptTag({content:b.outputFiles[0].text})
   await p.getByText('Garden milk',{exact:true}).first().waitFor()
 }
 await open()
 assert.deepEqual(await p.evaluate(()=>{
   const purchases=[610,1040,1040].map((amount,i)=>({status:'Delivered',invoice:'sale'+i,dispatch:{ticket:{businessDate:'2026-12-19'}},items:[{id:'x',quantity:i+1}],amount}))
   const data=[...purchases,purchases[0],{...purchases[0],invoice:'failed',status:'DeliveryUnsuccessful'}]
   const calc=(m,y)=>budgetHistory(data,[{id:'x',price:90}],m,y)
   inbox.appendOrderNotification('s',{id:'n',kind:'order',orderId:'473af515',createdAt:new Date().toISOString(),title:'Arrived',body:'Here'})
   return [canPlaceVoice(true),calc(12,2026).hasData,calc(1,2027).suggestions[0].suggested_qty,purchases.reduce((s,o)=>s+o.amount,0),inbox.getNotifications('s').length]
 }),[false,false,7,2690,1])
 for(const [name,n] of [['Last pack',5],['Garden milk',10]]){
  await p.locator('.product-card').filter({hasText:name}).getByText('+ Add').click()
  await p.getByLabel(name+' planned quantity').fill(String(n))
 }
 await p.getByText(/2,250/).first().waitFor()
 await p.getByLabel('Last pack planned quantity').fill('6')
 await p.getByText(/2,340/).first().waitFor()
 await p.getByText('Review',{exact:false}).last().click()
 await p.getByRole('button',{name:'Fixed',exact:true}).click()
 await p.getByText('Save Budget',{exact:true}).click()
 await p.waitForFunction(()=>window.message==='fixture declined')
 await p.screenshot({path:path.join(process.env.B02_QA,'mobile-budget.png'),fullPage:true})
 for(const args of [['two'],['one',11],['one',12,'other']]){
   await open(...args)
   assert.equal(await p.getByLabel('Last pack planned quantity').count(),0)
   if(args.length!==2)assert.equal(await p.evaluate(()=>{const shop=location.pathname.split('/')[1];inbox.clearAll(shop);return inbox.unreadCount(shop)}),0)
 }
 await open('one',12,'s',true)
 await p.getByText(/Could not check your saved plan/).waitFor()
 assert.equal(await p.getByLabel('Garden milk planned quantity').inputValue(),'10')
 assert.equal(await p.getByLabel('Last pack planned quantity').inputValue(),'6')
 assert.equal(await p.evaluate(()=>inbox.unreadCount('s')),1)
 await p.evaluate(()=>{inbox.removeNotification('s','n');window.allow=true})
 assert.equal(await p.evaluate(()=>inbox.getNotifications('s').length),0)
 await p.getByText(/Review/).last().click()
 assert.ok(await p.getByText('Save Budget',{exact:true}).isDisabled())
 await p.evaluate(()=>{window.readFail=false})
 await p.getByRole('button',{name:'Retry',exact:true}).click()
 console.log('PASS failed plan read retains both quantities and blocks replacement until retry')
 await p.getByText('Save Budget',{exact:true}).click()
 await p.waitForFunction(()=>window.saved?.type==='Fixed')
 await open()
 assert.equal(await p.evaluate(()=>inbox.unreadCount('s')),0)
 await p.locator('.product-card').filter({hasText:'Garden milk'}).getByText('+ Add').click()
 await p.getByText(/Review/).last().click()
 for(const name of ['Fixed','Flexible'])await p.getByRole('button',{name,exact:true}).click()
 await p.evaluate(()=>{window.allow=true})
 await p.getByText('Save Budget',{exact:true}).click()
 await p.waitForFunction(()=>window.saved?.type==='Flexible')
 console.log('PASS persistent notification badge and scoped removal, actual Fixed and Flexible toggle')
 assert.equal(await p.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('budget-plan')).length),0)
 await p.goto('http://localhost/s/feedback?buyer=one')
 await p.addScriptTag({content:b.outputFiles[0].text})
 await p.getByRole('button',{name:'5 stars'}).first().click()
 await p.getByRole('tab',{name:'Complaint'}).click()
 assert.equal(await p.locator('.fb-star-btn--on').count(),0)
 await p.getByRole('tab',{name:'Product Request'}).click()
 assert.equal(await p.locator('.fb-star-btn').count(),0)
 await p.getByPlaceholder(/Organic almond milk/).fill('Synthetic product')
 await p.getByRole('button',{name:'Send Feedback'}).evaluate(b=>{b.click();b.click()})
 await p.waitForFunction(()=>window.sent?.length)
 assert.deepEqual(await p.evaluate(()=>[sent.length,sent[0].productRequest.productName,!!sent[0].overallRating]),[1,'Synthetic product',false])
 console.log('PASS feedback resets ratings, product-only fields and one adapter submission on double click')
 for(const installed of [false,true]){
   await p.goto('http://localhost/s/checkout')
   if(installed)await p.evaluate(()=>Object.defineProperty(navigator,'standalone',{value:true}))
   await p.addScriptTag({content:b.outputFiles[0].text})
   await p.waitForTimeout(180)
   const prevented=await p.evaluate(()=>!window.dispatchEvent(new Event('beforeinstallprompt',{cancelable:true})))
   assert.equal(prevented,!installed)
   await p.waitForTimeout(2200)
   assert.equal(await p.locator('.pwa-install-banner').count(),0)
   await p.evaluate(()=>{history.pushState(null,'','/s/products');dispatchEvent(new PopStateEvent('popstate'))})
   await p.waitForTimeout(200)
   assert.equal(await p.locator('.pwa-install-banner').count(),installed?0:1)
 }
 console.log('PASS Chrome delayed install prompt hidden during checkout and restored afterwards, simulated installed mode remains clear')
 const inboxPage=async(buyer='one',shop='s')=>{
   await p.goto('http://localhost/'+shop+'/inbox?buyer='+buyer)
   const css=fs.readdirSync(path.join(root,'dist/assets')).filter(f=>/^index-.*css$/.test(f))
   assert(css.length)
   for(const f of css)await p.addStyleTag({path:path.join(root,'dist/assets',f)})
   await p.addScriptTag({content:b.outputFiles[0].text})
   await p.getByText('Notifications',{exact:true}).first().waitFor()
 }
 const mutations=[]
 p.on('request',r=>{if(r.method()!=='GET')mutations.push(r.method())})
 // Other buyer and other shop start empty. Populate both so deletion of their rows cannot pass.
 for(const [buyer,shop] of [['two','s'],['one','other']]){
   await inboxPage(buyer,shop)
   assert.equal(await p.locator('.notifications-item').count(),0)
   await p.evaluate(shop=>inbox.appendOrderNotification(shop,{id:'other',kind:'order',orderId:'other',
    createdAt:new Date().toISOString(),title:'Unrelated',body:'Unchanged'}),shop)
 }
 await inboxPage()
 await p.evaluate(()=>{
   inbox.clearAll('s')
   for(let i=0;i<32;i++)inbox.appendOrderNotification('s',{id:'n-'+i,kind:'order',orderId:i<2?'473af515':'other-'+i,createdAt:new Date(Date.UTC(2026,11,20,0,i)).toISOString(),title:'Event '+i,body:'ON_THE_WAY'})
 })
 const unrelated=()=>p.evaluate(()=>Object.fromEntries(Object.entries(localStorage)
   .filter(([key,value])=>!(key.startsWith('myshop_customer_notif_v2_')&&key.endsWith(':one')&&
   !key.includes('other')))))
 const before=await unrelated()
 assert.equal(Object.keys(before).filter(k=>k.startsWith('myshop_customer_notif_v2_')).length,2)
 for(const [w,h,scheme] of [[390,844,'light'],[1280,720,'dark']]){
   await p.setViewportSize({width:w,height:h})
   await p.emulateMedia({colorScheme:scheme})
   await inboxPage()
   await p.evaluate(()=>document.body.style.zoom='125%')
   const group=p.getByText(/Order 473AF515/)
   await group.press('Enter')
   const target=p.getByRole('button',{name:'Remove Event 0',exact:true})
   await target.scrollIntoViewIfNeeded()
   const bounds=await target.boundingBox()
   assert(bounds&&bounds.y>=0&&bounds.y+bounds.height<=h+1&&bounds.x+bounds.width<=w+1,JSON.stringify(bounds))
   await p.screenshot({path:path.join(process.env.B02_QA,'notifications-'+w+'.png')})
   console.log('PASS notification last row',w,scheme,JSON.stringify(bounds))
 }
 await p.getByText(/Unread · Event 0$/).locator('xpath=ancestor::button[1]').press('Enter')
 await p.getByText('Order fixture').waitFor()
 assert.equal(new URL(p.url()).pathname,'/s/orders/473af515')
 assert.equal(await p.evaluate(()=>inbox.unreadCount('s')),31)
 await p.goBack()
 const summary=p.getByText(/Order 473AF515/)
 await summary.press('Enter')
 await p.getByRole('button',{name:'Remove Event 0',exact:true}).press('Enter')
 await inboxPage()
 assert.equal(await p.evaluate(()=>inbox.getNotifications('s').length),31)
 assert.equal(await p.getByRole('button',{name:'Remove Event 0',exact:true}).count(),0)
 assert.deepEqual(await unrelated(),before)
 assert.equal(await p.evaluate(()=>inbox.unreadCount('s')),31)
 const clear=p.locator('button.notifications-clear')
 p.once('dialog',d=>d.dismiss())
 await clear.click()
 assert.equal(await p.evaluate(()=>inbox.getNotifications('s').length),31)
 p.once('dialog',d=>d.accept())
 await clear.click()
 await inboxPage()
 assert.equal(await p.evaluate(()=>inbox.getNotifications('s').length),0)
 assert.deepEqual(await unrelated(),before)
 assert.deepEqual(mutations,[])
 for(const [buyer,shop] of [['two','s'],['one','other']]){
   await inboxPage(buyer,shop)
   assert.deepEqual(await p.evaluate(s=>inbox.getNotifications(s).map(n=>[n.id,n.read]),shop),[['other',false]])
 }
 console.log('PASS unchanged unrelated storage, 2 populated control inboxes, 0 HTTP writes across remove, reload and clear')
 console.log('PASS grouped 473af515 keyboard route, Back, badge, removal, reload, buyer and shop isolation, cancelled and confirmed clear')
 console.log('PASS Chrome with fixture API: prior month, duplicates, failed exclusion, 2690, disabled voice, scoped notifications, 2250 to 2340, failed save, customer/shop/month recovery, Fixed save')
 // December Manual via the actual dashboard and browser history (synthetic API).
 await p.clock.setFixedTime(new Date('2026-12-21T10:00:00Z'))
 await p.goto('http://localhost/plan/budget?buyer=owner')
 await p.addStyleTag({content:fs.readFileSync(path.join(root,'src/index.css'),'utf8')})
 await p.addScriptTag({content:b.outputFiles[0].text})
 const manual=p.getByRole('link',{name:'Create Manually',exact:true}).first()
 await manual.click()
 await p.getByText(/December 2026/).first().waitFor()
 const choose=name=>p.locator('.product-card').filter({hasText:name}).getByText('+ Add').click()
 const label=p.getByLabel('Garden milk planned quantity')
 const dialog=async (which,control)=>{
   let prompted=false
   p.once('dialog',d=>{prompted=true;return which?d.accept():d.dismiss()})
   await control.click()
   assert(prompted)
 }
 await choose('Garden milk')
 await label.fill('2.5')
 await choose('Last pack')
 await p.getByRole('button',{name:'Increase'}).last().click()
 await p.getByRole('button',{name:'Decrease'}).last().click()
 await p.getByText(/540/).first().waitFor()
 await p.getByTitle('Go back').click()
 await p.getByLabel('Quantity for Garden milk').waitFor()
 await p.getByText(/Neither mode reserves stock or blocks checkout/).waitFor()
 await dialog(false,p.getByTitle('Go back'))
 await p.getByLabel('Quantity for Garden milk').waitFor()
 await dialog(true,p.getByTitle('Go back'))
 await manual.click()
 assert.equal(await label.inputValue(),'2.5')
 await dialog(false,p.getByRole('button',{name:'Discard draft'}))
 assert.equal(await label.inputValue(),'2.5')
 console.log('PASS December dashboard Manual, add, fractional input, increment and decrement, review 540, cancelled Back, confirmed Back, reopen, cancelled discard')
 await p.evaluate(()=>window.historyFail=true)
 await p.getByRole('button',{name:/Quick/}).first().click()
 await p.getByText('History unavailable').waitFor()
 await p.evaluate(()=>window.historyFail=false)
 await p.getByRole('button',{name:'Retry'}).click()
 await p.getByText('No eligible items from the previous month').waitFor()
 await p.getByText(/Quick uses previous-month/).waitFor()
 await p.getByRole('button',{name:/Clone/}).first().click()
 await p.getByRole('button',{name:/Manual/}).first().click()
 assert.equal(await label.inputValue(),'2.5')
 await p.getByText(/Review/).last().click()
 await p.getByRole('button',{name:'Fixed',exact:true}).click()
 await p.getByRole('button',{name:'Flexible',exact:true}).click()
 await p.getByText(/540/).first().waitFor()
 console.log('PASS history failure, retry and distinct empty state, Quick, Clone, Manual, Review and plan labels retained quantities')
 await p.getByText(/\/ litre/).waitFor()
 await p.getByText(/\/ pack/).waitFor()
 await p.screenshot({path:path.join(process.env.B02_QA,'manual-review.png'),fullPage:true})
 await p.getByRole('button',{name:'Remove',exact:true}).first().click()
 await p.getByRole('button',{name:'Remove',exact:true}).first().click()
 await p.waitForFunction(()=>Object.entries(localStorage).some(([k,v])=>k.startsWith('budget-plan')&&JSON.parse(v).items.length===0))
 await dialog(true,p.getByTitle('Go back'))
 await manual.click()
 await p.getByText('Garden milk',{exact:true}).first().waitFor()
 assert.equal(await label.count(),0)
 await choose('Garden milk')
 await dialog(true,p.getByRole('button',{name:'Discard draft'}))
 await manual.click()
 await p.getByText('Garden milk',{exact:true}).first().waitFor()
 assert.equal(await label.count(),0)
 assert.equal(await p.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('budget-plan')).length),0)
 console.log('PASS litre and pack in review, remove to empty, leave and reopen, explicit discard, empty relaunch')
 } finally {await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1})
