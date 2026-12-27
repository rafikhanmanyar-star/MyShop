// Session 01. Requires disposable PostgreSQL, never an installed service.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),net=require('node:net')
const {pathToFileURL}=require('node:url'),{randomUUID}=require('node:crypto'),{chromium}=require('playwright')
const env=process.env,old=process.argv[2]==='before',mode=process.argv[3]||'simple',root=env.APP_HOME
const packaged=process.argv[2].startsWith('pack')
const base=old?env.OLD_HOME:packaged?path.join(env.QA_HOME,'inspect-standalone/payload/resources'):root,output=path.join(env.QA_HOME,process.argv[2]+'-'+mode)
fs.mkdirSync(output,{recursive:true})
const out=n=>path.join(output,n)
const record=(...data)=>{const line=JSON.stringify(data);fs.appendFileSync(out('checks.jsonl'),line+'\n');process.stdout.write(line+'\n')}
assert(env.PGHOST==='127.0.0.1'&&+env.PGPORT>=55910&&+env.PGPORT<60440&&env.PGDATABASE==='phase1_old'&&/^drill_/.test(env.PGUSER))
const connect=net.Socket.prototype.connect
let port=0
net.Socket.prototype.connect=function(...args){
 const a=Array.isArray(args[0])?args[0]:args
 const {host,port:p}=typeof a[0]==='object'?a[0]:{host:a[1],port:a[0]}
 if(!['127.0.0.1','localhost'].includes(host)||![+env.PGPORT,port].includes(+p))throw Error('external connection refused')
 return connect.apply(this,args)
}
const owner=JSON.parse(fs.readFileSync(env.UAT_OWNER_PATH))
const prefix=path.join(base,'server','dist'),load=s=>import(pathToFileURL(path.join(prefix,s+'.js')).href)
const {Client}=require(path.join(root,'server/node_modules/pg'))
let browser,server,p,stage='identity'
const sql=new Client()
async function main(){
 await sql.connect()
 const row=(await sql.query("select current_setting('data_directory') dir,inet_server_port() p,current_user u")).rows[0]
 assert(path.resolve(row.dir).toLowerCase()===path.resolve(env.DRILL_FOLDER).toLowerCase()&&row.p===+env.PGPORT&&row.u===env.PGUSER)
 const db=q=>sql.query(q).then(r=>r.rows)
 assert(/^trial-[a-f0-9]{32}$/i.test(path.basename(path.dirname(row.dir))))
 const terminal=(await db("select * from shop_terminals where name='UAT Simple'"))[0]
 assert(terminal)
 const tenant=terminal.tenant_id,branch=terminal.branch_id
 stage='server'
 Object.assign(env,{MYSHOP_EDITION:mode==='cloud'?'simple':mode,MYSHOP_MODE:mode==='network'?'network-main':'simple',MYSHOP_HYBRID_ENABLED:'true',
 CLIENT_DIST_PATH:path.resolve(base,'client',(old||packaged)?'dist':mode==='cloud'?'dist-cloud':'dist-standalone'),NODE_ENV:'production',JWT_SECRET:randomUUID(),DATABASE_URL:'postgresql://myshop_app:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+env.PGDATABASE})
 const {createApp}=await load('api/app')
 const api=createApp()
 server=await new Promise(r=>{const s=api.listen(0,'127.0.0.1',()=>r(s))})
 port=server.address().port
 const local='http://127.0.0.1:'+port,origin=mode==='cloud'?'http://127.0.0.1':local
 browser=await chromium.launch({headless:true,executablePath:env.CHROMIUM_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--disable-background-networking','--disable-sync','--no-first-run']})
 p=await browser.newPage({timezoneId:'Asia/Karachi',acceptDownloads:true,hasTouch:true,viewport:{width:1440,height:900},serviceWorkers:'block',extraHTTPHeaders:{'x-myshop-device-id':terminal.device_id}})
 await p.route('**/*',async r=>{
   const url=new URL(r.request().url())
   if(url.origin!==origin)return r.abort()
   if(mode!=='cloud')return r.continue()
   if(r.request().resourceType()==='eventsource'||url.pathname.endsWith('/stream')||r.request().headers().accept==='text/event-stream')return r.fulfill({status:204})
   const opts={url:local+url.pathname+url.search,maxRedirects:0}
   if(url.pathname==='/api/auth/login')opts.postData={...r.request().postDataJSON(),org_id:tenant}
   return r.fulfill({response:await r.fetch(opts)})
 })
 p.on('pageerror',e=>record('pageerror',e.name))
 p.on('response',r=>{if(r.status()>=400)record('HTTP',r.status(),new URL(r.url()).pathname)})
 p.setDefaultTimeout(6000)
 await p.clock.setFixedTime(new Date('2026-12-23T08:00:00Z'))
 const sleep=n=>p.waitForTimeout(n),body=()=>p.locator('body').innerText(),shot=n=>p.screenshot({path:out(n+'.png')})
 stage='sign-in'
 await p.goto(origin+'/?org_id='+tenant+'&branch_id='+branch)
 if(mode==='cloud'){
   await p.fill('#shop-code','sample-shop')
   // The test shop has a standalone identity. Only emulate its shop code lookup for the Cloud UI fixture.
 }
 await p.fill('#login-username',owner.username);await p.fill('#login-password',owner.password);await p.press('#login-password','Enter')
 await p.getByText('Reports',{exact:true}).first().waitFor()
 const link=async href=>{const l=p.locator('a[href="'+href+'"]').first();if(await l.count())await l.click();else await p.goto(origin+href+'?org_id='+tenant+'&branch_id='+branch)}
 const click=async text=>p.getByText(text,{exact:typeof text==='string'}).first().click()
 const btn=text=>p.getByRole('button',{name:text,exact:true}).first()
 const rows=p.locator('tr[data-register-row]'),dialog=p.getByRole('dialog',{name:'Report detail'})
 async function report(g,t){
  stage=t;await link('/dashboard/reports');await p.getByText(g).last().click();await click(t);await btn('This month').click();await rows.first().waitFor();await sleep(150)
 }
 const routes=process.argv[2].startsWith('routes')
 if(routes){
   const {editionCatalog,hybridReports}=await load('services/reporting/reportCatalog')
   const list=[...editionCatalog(mode),...(mode==='cloud'?[]:hybridReports())]
   const go=async url=>p.evaluate(path=>{history.pushState({idx:history.length},'',path);dispatchEvent(new PopStateEvent('popstate'))},url)
   await p.route('**/reports/catalog',r=>r.fulfill({json:{items:list}}))
   await p.route('**/reports/data/**',async r=>{
     const [category,slug]=new URL(r.request().url()).pathname.split('/').slice(-2)
     await r.fulfill({json:{meta:{category,reportSlug:slug,shop:'Sample shop',limit:100,offset:0},columns:['Reference','Orders','Revenue'],rows:[[slug,4,3120]],total:1}})
   })
   const results=[]
   await link('/dashboard/reports')
   for(const {category,slug} of list){
     const key=category+'/'+slug
     stage='route '+key
     await go('/dashboard/reports/'+key+'?preset=this_month')
     const target=rows.filter({hasText:slug}).first()
     await target.waitFor()
     await target.evaluate(el=>el.focus())
     await p.keyboard.press('Enter')
     await dialog.getByText(slug,{exact:true}).waitFor()
     await p.mouse.click(5,5)
     await dialog.waitFor({state:'hidden'})
     assert(p.url().includes('/'+key))
     results.push([mode,key,'populated adapter fixture','PASS'])
     fs.writeFileSync(out('routes.csv'),['edition,route,source,result',...results.map(r=>r.join(','))].join('\n'))
   }
   record('PASS route coverage',mode,results.length)
   const custom=async(label,trigger,title)=>{
    stage=label
    await trigger.click({timeout:3500})
    const view=p.getByRole('dialog',{name:title}).last()
    await view.waitFor({timeout:3500})
    await sleep(180);await shot(label)
    const href=p.url()
    await p.mouse.click(5,6);await view.waitFor({state:'hidden',timeout:2000})
    assert.equal(p.url(),href)
    record('PASS custom',label)
   }
   {
     await go('/procurement')
     await custom('bill',p.locator('td button').filter({hasText:/^#/}).first(),/Bill|purchase bill/i)
     await p.getByText('Reports',{exact:true}).last().click()
     await custom('supplier',p.locator('[aria-label="Supplier ledger entries"] td button').first(),/Supplier document/i)
     await go('/inventory')
     await click('List')
     await p.getByText(/Breakfast tea/i).first().click()
     await custom('stock',btn('History'),/Stock history/i)
     await p.route('**/shop/khata/**',r=>{
       const url=r.request().url()
       const account={id:'sample',name:'Test ledger',customer_id:'sample',customer_name:'Test ledger',balance:90,total_debit:90,total_credit:0}
       return r.fulfill({json:url.includes('/customer/')?{totalDebit:90,totalCredit:0,balance:90}:url.includes('/ledger')?[{...account,debit:90,credit:0,created_at:'2026-12-19T10:00:00Z',description:'Sale'}]:[account]})
     })
     await go('/khata')
     await p.getByText(/Test ledger/).first().click()
     await custom('statement',btn('Print statement'),/Statement/i)
   }
   await p.goto('about:blank');await p.unrouteAll({behavior:'wait'})
   return
 }
 await report(/^Sales$/,'Daily Sales Report')
 const sales=rows.filter({hasText:/3,?120/}).first()
 await sales.click();await dialog.waitFor();await shot('daily')
 const place=p.locator('a[href="/inventory"]').first()
 const pos=await place.boundingBox()
 await p.mouse.click(pos.x+8,pos.y+5);await sleep(150)
 record('daily outside',await dialog.isVisible(),new URL(p.url()).pathname)
 if(old) {
 await link('/accounting');await sleep(1500)
 record('accounting',(await body()).split('This month in and out').at(-1).slice(0,178))
 await shot('overview')
 await report(/Cash & Shift/,'Register Activity');record('register',await rows.allInnerTexts())
 return
 }
 assert(!await dialog.isVisible()&&p.url().includes('/dashboard/reports/'))
 const same=p.url()
 await p.evaluate(()=>{window.print=()=>window.prints=(window.prints||0)+1})
 let downloads=0
 p.on('download',()=>downloads++)
 stage='gestures'
 const outside=async(x,y)=>{await p.mouse.click(x,y);await dialog.waitFor({state:'hidden'});assert.equal(p.url(),same)}
 for(const item of [btn('Print'),btn('Excel'),btn('Today'),p.locator('header').first(),sales]){
   const b=await item.boundingBox();if(!b)continue
   await sales.click();await dialog.waitFor()
   const area=await dialog.boundingBox(),x=b.x+5,y=b.y+4
   if(x>area.x&&x<area.x+area.width&&y>area.y&&y<area.y+area.height){await p.keyboard.press('Escape');continue}
   await outside(x,y)
   assert(await sales.evaluate(el=>document.activeElement===el))
 }
 const filters=p.getByRole('searchbox',{name:/report/i}).first()
 await filters.fill('2026')
 await sleep(420)
 const choice=rows.first()
 await choice.press('Enter');await dialog.waitFor();await p.mouse.click(7,7)
 assert.equal(await filters.inputValue(),'2026')
 await filters.fill('');await sleep(400)
 await sales.press('Enter')
 const b=await dialog.boundingBox()
 await p.mouse.click(b.x+6,b.y+8)
 await p.mouse.move(b.x+40,b.y+50);await p.mouse.down();await p.mouse.move(6,7,{steps:6});await p.mouse.up()
 assert(await dialog.isVisible())
 await p.keyboard.press('Escape')
 await sales.click();await dialog.getByRole('button',{name:'Close',exact:true}).click()
 await sales.click();await dialog.getByText(/Back to results/).click()
 await sales.click();await p.touchscreen.tap(2,3);await dialog.waitFor({state:'hidden'})
 assert.equal(downloads,0);assert.equal(await p.evaluate(()=>window.prints||0),0)
 record('PASS guarded controls, keyboard, focus, drag, touch',same.split('?')[0])
 const go=async url=>p.evaluate(path=>{history.pushState({idx:history.length},'',path);dispatchEvent(new PopStateEvent('popstate'))},url)
 const apiRows={}
 const navigate=async (key,period='custom&from=2026-12-01&to=2026-12-23')=>{
   stage=key
   const req=p.waitForResponse(r=>r.url().includes('/reports/data/'+key+'?')&&r.url().includes('complete=1')&&r.status()!==0)
   await go('/dashboard/reports/'+key+'?preset='+period)
   const res=await req;assert.equal(res.status(),200)
   const json=await res.json()
   if(json.rows.length)await rows.first().waitFor()
   await sleep(100)
   record('API',key,json.rows.length<12?json.rows:json.rows.length)
   return apiRows[key]=json.rows
 }
 stage='Accounting · invalid, retry'
 const tender='**/reports/data/sales/payment-method-summary?*'
 const bad=r=>r.fulfill({json:{columns:['Payment','Orders','Revenue'],rows:[],total:0}})
 await p.route(tender,bad)
 await link('/accounting')
 await btn('Try again').waitFor();await shot('invalid')
 await p.unroute(tender,bad)
 const paid=p.waitForResponse(r=>r.url().includes('/sales/payment-method-summary?')&&r.ok())
 await btn('Try again').click()
 record('payment summary',(await (await paid).json()).rows)
 await sleep(650)
 const overview=(await body()).split('This month in and out').at(-1).slice(0,300)
 record('overview',overview);assert.match(overview,/cash sales\s+430/);assert.match(overview,/invoiced[^\n]+2,690/)
 await shot('overview')
 await p.getByRole('tab',{name:'Sales',exact:true}).click();await sleep(500)
 record('sales tab',(await body()).split('Hybrid COD').at(-1).slice(0,160));await shot('sales')
 await link('/dashboard/reports');await sleep(350)
 const activity=await navigate('cash_shift/register-activity')
 assert.deepEqual(activity.map(r=>r.slice(0,3)),[['Hybrid · Auto-posted',3,2690],['UAT Simple',1,430]])
 await p.getByLabel('Channel',{exact:true}).selectOption('hybrid')
 assert.equal(await rows.count(),2);record('filtered register',await rows.allInnerTexts())
 await shot('register')
 const exportSheet=async name=>{
  const download=p.waitForEvent('download')
  await btn('Excel').click();await (await download).saveAs(out(name+'.xlsx'))
  const xlsx=require(path.join(root,'client/node_modules/xlsx'))
  const file=xlsx.readFile(out(name+'.xlsx'))
  return xlsx.utils.sheet_to_json(file.Sheets[file.SheetNames[0]],{header:1})
 }
 const filtered=await exportSheet('filtered')
 assert.deepEqual(filtered.at(-1).slice(1,4),[3,2690,0]);assert.equal(filtered.length,3)
 const cash=await navigate('sales/payment-method-summary')
 const tenders=await exportSheet('tenders')
 assert.deepEqual(tenders.slice(1),cash)
 record('PASS numeric payment and filtered exports')
 const cashier=await navigate('cash_shift/cashier-performance')
 assert.equal(cashier.reduce((n,r)=>n+r[3],0),3120)
 const drawer=await navigate('cash_shift/cash-drawer-summary')
 assert.deepEqual(drawer.map(r=>[r[7],r[8],r[9],r[13],r[14]]),[[1650,430,1000,3080,0],[0,0,1650,1650,0]])
 assert(!drawer[1][15].includes('Rider'));await shot('drawer')
 assert.equal((await navigate('cash_shift/cash-difference-report')).length,0);await shot('no-variance')
 const x='cash_shift/interim-shift-report-x-report'
 const live=await navigate(x,'today')
 assert.equal(live.length,1);assert.deepEqual(live[0].slice(3,8),[1650,3080,'Uncounted','Uncounted','open'])
 await rows.first().click();await dialog.waitFor()
 await dialog.locator('iframe[title="Interim print"]').evaluate(f=>f.contentWindow.print=()=>window.xPrint=f.contentDocument.body.innerText)
 await btn('Print interim X').click();assert.match(await p.evaluate(()=>window.xPrint),/Interim X[\s\S]+3,080/)
 await shot('interim');await p.keyboard.press('Escape')
 assert.equal((await navigate(x)).length,2)
 const z=await navigate('cash_shift/shift-closing-z-report')
 assert.equal(z.length,1);assert.deepEqual(z[0].slice(3,8),[0,1650,1650,0,'closed'])
 const frame=p.frameLocator('#closing-preview')
 for(const trigger of ['link','row','keyboard']){
  if(trigger==='link')await btn('View closing report').click()
  if(trigger==='row')await rows.first().locator('td').nth(2).click()
  if(trigger==='keyboard')await rows.first().press('Enter')
  await frame.locator('h1').waitFor()
  const slip=await frame.locator('body').innerText()
  if(trigger==='link'){record('Z',slip);await shot('slip')}
  assert.match(slip,/Hybrid Simple UAT/i);assert.match(slip,/4 linked/)
  assert(slip.includes(z[0][10]))
  if(trigger==='row'){
    await p.locator('#closing-preview').evaluate(f=>f.contentWindow.print=()=>window.zPrint=f.contentDocument.body.innerText)
    await btn('Reprint').click();await p.waitForFunction(()=>window.zPrint)
    assert.equal(await p.evaluate(()=>window.zPrint),slip)
  }
  if(trigger==='keyboard'){
    await frame.locator('h1').click()
    await p.keyboard.press('Escape')
  }else await p.mouse.click(4,6)
  await dialog.waitFor({state:'hidden'})
 }
 const late=r=>setTimeout(()=>r.continue().catch(()=>{}),550)
 await p.route('**/*closingId=*',late)
 await rows.first().click();await dialog.waitFor();await p.keyboard.press('Escape')
 await p.unroute('**/*closingId=*',late)
 await sleep(700);assert(!await dialog.isVisible())
 record('PASS Z link, row, keyboard, reprint, late dismiss')
 await navigate(x)
 await p.route('**/*closingId=*',late)
 await rows.filter({hasText:'closed'}).first().click();await dialog.waitFor()
 await p.mouse.click(5,6)
 await rows.filter({hasText:'Uncounted'}).first().click()
 await p.unroute('**/*closingId=*',late);await sleep(720)
 assert.match(await dialog.innerText(),/Uncounted/);assert.equal(await dialog.locator('#closing-preview').count(),0)
 await p.keyboard.press('Escape')
 record('PASS rapid Z to live X selection')
 const trial=await navigate('financial/trial-balance')
 assert.deepEqual(trial.at(-1).slice(3),[9155,9155,0,0,5185,5185])
 await shot('trial')
 assert.deepEqual((await exportSheet('trial')).at(-1).slice(3),[0,0,9155,9155,5185,5185])
 await rows.filter({hasText:'11181'}).first().click()
 await dialog.getByText('View period ledger').click()
 await rows.filter({hasText:'11181'}).first().waitFor()
 assert((await rows.allInnerTexts()).every(r=>r.includes('11181')))
 await p.goBack();await rows.filter({hasText:'Grand total'}).first().waitFor()
 record('PASS period ledger and return')
 await p.getByLabel('Hide zero closing balances').check()
 assert(!/2,650/.test((await rows.allInnerTexts()).join()))
 const profit=await navigate('financial/profit-loss')
 assert.deepEqual(profit.map(r=>r[1]),[3120,1320,1800,0,1800]);await shot('profit')
 await btn('Print').click()
 assert.equal(await p.evaluate(()=>window.prints),1)
 for(const label of ['Excel','PDF']){
  const file=p.waitForEvent('download')
  await btn(label).click();const item=await file
  await item.saveAs(out('profit.'+(label==='PDF'?'pdf':'xlsx')))
 }
 assert.deepEqual((await exportSheet('profit')).slice(1),profit)
 const pdf=fs.readFileSync(out('profit.pdf'),'latin1')
 for(const v of ['3120','1320','1800','Net profit'])assert(pdf.includes(v))
 record('PASS profit print invocation, PDF and numeric spreadsheet')
 const unchanged=await db("select id,md5(to_jsonb(s)::text) h from cashier_shifts s order by id")
 const posted=await db("select j.id,sum(l.debit) dr,sum(l.credit) cr,count(*)::int n from journal_entries j join ledger_entries l on l.journal_entry_id=j.id and l.tenant_id=j.tenant_id where j.status='Posted' group by j.id")
 assert.equal(posted.length,11);assert.equal(posted.reduce((v,r)=>v+r.n,0),31);assert(posted.every(r=>r.dr===r.cr))
 record('balanced journals and lines',posted.length,31)
 record('origin trace',await db("select left(id,8) sale,left(payment_details->>'order',8) linked,payment_method,grand_total,created_at from shop_sales order by created_at"))
 record('handovers',await db("select left(shift_id::text,8) session_id,amount/100 cash from hybrid.receipts order by shift_id,amount"))
 stage='all periods'
 await go('/accounting?tab=statements')
 await p.getByText(/All recorded periods/).first().waitFor();await sleep(950)
 const full=(await body()).split('All recorded periods')
 record('All periods',full[0].slice(-70),full[1]?.slice(0,330));await shot('all')
 assert.match(full[0],/HYBRID SIMPLE UAT/i)
 assert.match(full[1],/1,800/)
 stage='ledger'
 await go('/accounting?tab=ledger')
 const journal=p.getByRole('button',{name:/Journal .*open details/}).first()
 await journal.click();const drawerPanel=p.locator('[role=dialog]').last()
 await drawerPanel.waitFor();await sleep(300);await shot('journal')
 await p.mouse.click(7,8);await drawerPanel.waitFor({state:'hidden'})
 await journal.press('Enter');await drawerPanel.waitFor();await p.keyboard.press('Escape');await drawerPanel.waitFor({state:'hidden'})
 record('PASS journal outside and Escape')
 if(mode==='simple'){
  stage='Day Summary'
  await go('/day')
  await p.getByLabel('Pick date').fill('2026-12-19')
  await p.getByText(/Day 1 · closed/i).click()
  await p.getByText(/4 linked/).first().waitFor()
  await shot('day')
  await p.evaluate(()=>{
   const add=document.body.appendChild.bind(document.body)
   document.body.appendChild=function(child){
    const ret=add(child)
    if(child.tagName==='IFRAME')child.contentWindow.print=()=>window.daySlip=child.contentDocument.body.innerText
    return ret
   }
  })
  await btn('Print Closing Report (80 mm)').click();await p.waitForFunction(()=>window.daySlip)
  const ds=await p.evaluate(()=>window.daySlip)
  record('Day print',ds.slice(0,230))
  assert.match(ds,/Hybrid Simple UAT/i);assert(ds.includes('4 linked')&&ds.includes(z[0][10])&&ds.includes('1,650')&&ds.includes('11:01:39'))
 }
 assert.deepEqual(await db("select id,md5(to_jsonb(s)::text) h from cashier_shifts s order by id"),unchanged)
 record('PASS shifts unchanged')
 // Isolated input variations only after reconciling the unmodified clone.
 stage='signed-in allocation and return dates'
 const payments='sales/payment-method-summary'
 const sale=(await db("select id from shop_sales where payment_method='Cash'"))[0]
 const parts=[{method:'Cash',amount:300},{method:'Card',amount:200}]
 for(const legs of [parts,[...parts].reverse()]){
   await sql.query("update shop_sales set payment_details=$1 where id=$2",[JSON.stringify(legs),sale.id])
   const mixed=await navigate(payments)
   assert.deepEqual(mixed.map(r=>r.slice(0,3)),[['Card',1,200],['Cash',1,230],['Hybrid COD',3,0],['All receipts',4,430]])
   await go('/accounting');await p.getByText(/Hybrid COD invoiced/).first().waitFor()
   const figures=(await body()).split('This month in and out').at(-1)
   assert.match(figures,/cash sales\s+230/);assert.match(figures,/Card\s+200/)
   await shot('mixed-'+legs[0].method)
 }
 await sql.query("insert into shop_sales_returns(tenant_id,branch_id,return_number,original_sale_id,return_type,refund_method,total_return_amount,return_date) values($1,$3,'SESSION-RETURN',$2,'PARTIAL','CASH',15,'2026-12-21 12:00:00')",[tenant,sale.id,branch])
 const returned=await navigate(payments,'custom&from=2026-12-21&to=2026-12-21')
 assert.deepEqual(returned.at(-1),['All receipts',0,0,0,0,0,15])
 const issued=await navigate(payments,'custom&from=2026-12-19&to=2026-12-19')
 assert.deepEqual(issued.at(-1),['All receipts',4,430,0,2690,0,0])
 const empty=await navigate(payments,'custom&from=2026-12-05&to=2026-12-05')
 assert.equal(empty.length,0)
 record('PASS return date, zero activity and both split orders')
 await sql.query("update shop_sales set status='Void' where id=$1",[sale.id])
 const voided=await navigate('cash_shift/register-activity')
 assert.deepEqual(voided.find(r=>r[4]==='Counter').slice(1,4),[0,0,1])
 await sql.query("update shop_sales set status='Completed' where id=$1",[sale.id])
 await sql.query(`insert into shop_sales(tenant_id,branch_id,terminal_id,user_id,sale_number,subtotal,tax_total,
   discount_total,grand_total,total_paid,change_due,payment_method,payment_details,shift_id,barcode_value,status,
   correction_status,reverses_id,created_at)
   select tenant_id,branch_id,terminal_id,user_id,'SESSION-RV',-subtotal,-tax_total,-discount_total,-grand_total,-grand_total,0,
     'Cash','[{"method":"Cash","amount":-430}]',shift_id,'SESSION-RV','Completed','reversal',id,'2026-12-22 12:00:00'
   from shop_sales where id=$1`,[sale.id])
 await go('/dashboard/reports');await sleep(160)
 const reversal=await navigate('cash_shift/register-activity','custom&from=2026-12-22&to=2026-12-22')
 assert.deepEqual(reversal.find(r=>r[4]==='Counter').slice(1,4),[0,-430,0])
 const net=await navigate('cash_shift/register-activity')
 assert.deepEqual(net.find(r=>r[4]==='Counter').slice(1,4),[1,0,0])
 const scoped=p.waitForResponse(r=>r.url().includes('/reports/data/cash_shift/register-activity?')&&r.url().includes('branchId='))
 await go('/dashboard/reports/cash_shift/register-activity?preset=this_month&branch='+randomUUID())
 const other=await scoped
 assert(other.status()===403||other.ok()&&(await other.json()).rows.length===0)
 record('PASS void, signed reversal and other branch',other.status())
 await go('/dashboard/reports');await sleep(140)
 stage='isolated out-of-range'
 const result=await db("update journal_entries set date='2026-11-15 12:00:00' where id=(select le.journal_entry_id from ledger_entries le join accounts a on a.id=le.account_id where a.code='41001' and le.credit=430 limit 1) returning date")
 assert.equal(result.length,1)
 await link('/dashboard/reports')
 const december=await navigate('financial/profit-loss')
 assert.equal(december[0][1],2690)
 const november=await navigate('financial/profit-loss','custom&from=2026-11-01&to=2026-11-30')
 assert.equal(november[0][1],430)
 record('PASS date filtering cloned sale journal',november[0],december[0])
 for(const variance of [7,-8]){
   await db("update cashier_shifts set variance_amount="+variance+",closing_cash_actual=closing_cash_expected+"+variance+" where status='closed'")
   const diff=await navigate('cash_shift/cash-difference-report')
   assert.deepEqual(diff[0].slice(-2),[Math.max(-variance,0),Math.max(variance,0)])
   await shot(variance>0?'excess':'shortage')
   await go('/dashboard/reports');await sleep(140)
 }
 await db("update shop_sales set terminal_id=null where payment_method<>'Hybrid COD'")
 const unknown=await navigate('cash_shift/register-activity')
 assert(unknown.some(r=>r[4]==='Unknown'&&r[2]===430))
 stage='scroll preservation'
 const wide='**/reports/data/sales/daily-sales-report?*'
 const populate=r=>r.fulfill({json:{meta:{shop:'Sample wide register'},columns:['Day',...Array.from({length:16},(_,i)=>'Long heading '+i)],
   rows:Array.from({length:85},(_,i)=>['item-'+(100+i),...Array(16).fill('wide cell '+i)]),total:85}})
 await p.route(wide,populate)
 await go('/dashboard/reports/sales/daily-sales-report?preset=this_month')
 await rows.filter({hasText:'item-151'}).first().waitFor()
 await p.locator('thead button').first().click()
 const chosen=rows.filter({hasText:'item-151'}).first()
 await chosen.evaluate(el=>{const sc=el.closest('table').parentElement;sc.scrollTop=el.offsetTop-120;sc.scrollLeft=228;el.focus({preventScroll:true})})
 const scroll=()=>chosen.evaluate(el=>{const sc=el.closest('table').parentElement;return [sc.scrollTop,sc.scrollLeft,window.scrollY]})
 const initial=await scroll()
 assert(initial[0]>0&&initial[1]>0)
 for(let i=0;i<2;i++){
   await chosen.press('Enter');await dialog.getByText('item-151').waitFor();await sleep(90)
   await p.mouse.click(10,10);await dialog.waitFor({state:'hidden'})
   assert.deepEqual(await scroll(),initial)
 }
 record('PASS both axes and same selection',initial)
 await p.unroute(wide,populate)
 stage='denied'
 const denied=await sql.query("update users set role='pos_cashier' where username=$1 and tenant_id=$2",[owner.username,tenant])
 assert.equal(denied.rowCount,1)
 const revoked=p.waitForResponse(r=>r.url().includes('/reports/data/financial/trial-balance?'))
 await go('/dashboard/reports/financial/trial-balance?preset=this_month')
 assert.equal((await revoked).status(),403);await sleep(400)
 assert(!await rows.count());await shot('denied')
 record('PASS role revoked · 403 and no data')
 await sql.query("update users set role='admin' where username=$1 and tenant_id=$2",[owner.username,tenant])
}
main().catch(async e=>{record('FAIL',stage,e.name,String(e.message).split('\n')[0].slice(0,170));if(p){await p.screenshot({path:out('failure.png')}).catch(()=>{});record((await p.locator('body').innerText()).slice(0,190))}process.exitCode=1}).finally(async()=>{if(browser)await browser.close();if(server)server.close();await sql.end();process.exit(process.exitCode||0)})
