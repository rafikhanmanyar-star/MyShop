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
 const stock=(await db('select distinct warehouse_id from shop_inventory'))[0]
 const api=createApp(undefined,{binding:{tenant,branch},warehouse:stock.warehouse_id,posting:{tenant,branch,cashCode:'11180',differenceCode:'11181'},enabled:()=>false})
 assert.deepEqual(api.locals.hybridAccountRoles,{tenant,cashCode:'11180',differenceCode:'11181'})
 server=await new Promise(r=>{const s=api.listen(0,'127.0.0.1',()=>r(s))})
 port=server.address().port
 const local='http://127.0.0.1:'+port,origin=mode==='cloud'?'http://127.0.0.1':local
 browser=await chromium.launch({headless:true,executablePath:env.CHROMIUM_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--disable-background-networking','--disable-sync','--no-first-run']})
 p=await browser.newPage({deviceScaleFactor:packaged?1.25:1,timezoneId:'Asia/Karachi',acceptDownloads:true,hasTouch:true,viewport:{width:1440,height:900},serviceWorkers:'block',extraHTTPHeaders:{'x-myshop-device-id':terminal.device_id}})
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
 const rows=p.locator('tr[data-register-row]'),dialog=p.getByRole('dialog').first()
 const go=async url=>p.evaluate(v=>{history.pushState({idx:history.length},'',v);dispatchEvent(new PopStateEvent('popstate'))},url)
 const period='?preset=custom&from=2026-12-01&to=2026-12-23'
 const open=async key=>{
  stage=key
  const reply=p.waitForResponse(r=>r.url().includes('/reports/data/'+key+'?')&&r.url().includes('complete=1'))
  await go('/dashboard/reports/'+key+period)
  const res=await reply;assert.equal(res.status(),200)
  const data=await res.json()
  if(data.rows.length)await rows.first().waitFor()
  await sleep(350)
  record('rows',key,data.rows)
  return data
 }
 const dismiss=async()=>{await p.mouse.click(7,7);await dialog.waitFor({state:'hidden'})}
 const counts=async()=>db("select count(distinct j.id)::int journals,count(*)::int lines,sum(l.debit) dr,sum(l.credit) cr from journal_entries j join ledger_entries l on j.id=l.journal_entry_id and j.tenant_id=l.tenant_id where j.status='Posted'")
 const baseline=await counts()
 assert.deepEqual(baseline,[{journals:11,lines:31,dr:'9155.00',cr:'9155.00'}])
 record('baseline',baseline)
 const drawer='cash_shift/cash-drawer-summary',trial='financial/trial-balance',ledger='financial/ledger-reports',x='cash_shift/interim-shift-report-x-report',reg='cash_shift/register-activity',cashier='cash_shift/cashier-performance'
 if(mode==='cloud'){
  const {editionCatalog}=await load('services/reporting/reportCatalog')
  const catalog=editionCatalog('cloud')
  await p.route('**/reports/catalog',r=>r.fulfill({json:{items:catalog}}))
  await go('/dashboard/reports');await sleep(420)
  for(const key of ['sales/daily-sales-report','financial/profit-loss','financial/balance-sheet','financial/ledger-reports']){
   if(!catalog.some(it=>it.category+'/'+it.slug===key)){record('not in cloud catalog',key);continue}
   const data=await open(key)
   if(key==='financial/profit-loss'){assert.equal(data.rows.at(-1)[1],1800);await shot('profit')}
   if(key==='financial/balance-sheet'){assert.equal(data.rows[0][1],3865);await shot('balance')}
   if(key.includes('ledger')||key.includes('daily')){
    await rows.first().click();await dialog.waitFor();await sleep(420)
    if(key.includes('ledger'))await dialog.getByText('Audit reference').waitFor()
    await shot(key.includes('ledger')?'journal':'daily')
    const url=p.url()
    await dismiss();assert.equal(p.url(),url)
   }
   record('PASS cloud client on isolated shop API',key)
  }
  assert.deepEqual(await counts(),baseline)
  return
 }
 await go('/accounting?month=2026-12');await p.getByText('UAT differences',{exact:true}).first().waitFor();await sleep(680);await shot('overview')
 assert((await body()).includes('UAT rider cash'))
 await open(drawer)
 for(const [width,height] of [[910,690],[1920,1080],[1536,864]]){
  await p.setViewportSize({width,height})
  const table=p.locator('table:has(tr[data-register-row])').first()
  const scroll=table.locator('..')
  for(const ratio of [0,0.5,1]){
   await scroll.evaluate((el,k)=>el.scrollLeft=k*(el.scrollWidth-el.clientWidth),ratio)
   await sleep(130)
   const coords=await table.evaluate(t=>[...t.rows[0].cells].slice(0,2).map((h,j)=>[h,t.rows[1].cells[j]].map(c=>Math.round(c.getBoundingClientRect().left))))
   record('align',width,ratio,coords)
   const onTop=await table.evaluate(t=>[0,1].every(i=>[t.rows[0].cells[i],t.rows[1].cells[i]].every(c=>{const b=c.getBoundingClientRect();return c.contains(document.elementFromPoint(b.x+11,b.y+10))})))
   record('fixed cells unobscured',onTop)
   if(!old)assert(onTop)
   if(ratio===1)await shot('drawer-'+width)
   if(!old)for(const [a,b] of coords)assert(Math.abs(a-b)<=1)
  }
 }
 await p.setViewportSize({width:1440,height:900})
 if(old){
  await open(trial);await rows.filter({hasText:'11181'}).first().click();await dialog.waitFor();await shot('trial');await dialog.getByText('View period ledger').click()
  await rows.filter({hasText:'11181'}).first().click();await dialog.waitFor();await shot('ledger');await dismiss()
  await open(reg);await rows.first().click();await dialog.waitFor();await shot('register');await dismiss()
  await open(x);await rows.first().click();await dialog.waitFor();await shot('interim');await dismiss()
  for(const slug of ['profit-loss','balance-sheet']){await open('financial/'+slug);await shot(slug)}
  for(const name of ['journal_entries','ledger_entries','shop_sales','shop_sales_items','shop_sale_items','hybrid.orders','hybrid.dispatch','hybrid.postings','hybrid.collections']){
   record('schema',name,(await db("select column_name from information_schema.columns where table_schema||'.'||table_name='"+(name.includes('.')?name:'public.'+name)+"'")).map(c=>c.column_name))
  }
  record('trace',await db("select j.id,j.reference,j.description,j.source_module,j.source_id from journal_entries j join ledger_entries l on l.journal_entry_id=j.id join accounts a on a.id=l.account_id where a.code='11181'"))
 }
 if(!old){
  await open(trial)
  const focus=rows.filter({hasText:'11181'}).first()
  const search=p.getByRole('searchbox',{name:/report/i}).first()
  await search.fill('11181');await sleep(320)
  await focus.click()
  const view=n=>p.getByRole('dialog',{name:n,exact:true}).last()
  const ledgerView=view('Account ledger'),journal=view('Posted journal'),receipt=view('Receipt')
  await ledgerView.getByText(/Opening 0.00/).waitFor()
  assert.match(await ledgerView.innerText(),/Closing 40.00/)
  await ledgerView.getByLabel('Find ledger entry').fill('no match')
  assert.match(await ledgerView.innerText(),/Closing 40.00/)
  await ledgerView.getByLabel('Find ledger entry').fill('')
  await shot('ledger')
  const ledgerLink=ledgerView.locator('tbody button').first()
  const journalRes=p.waitForResponse(r=>r.url().includes('ledger-reports?trace='))
  await ledgerLink.click()
  const jj=await (await journalRes).json()
  assert(jj.sale&&jj.journal.source_id===jj.sale.id)
  const dr=jj.lines.reduce((a,x)=>a+Number(x.debit),0)
  assert.equal(dr,jj.lines.reduce((a,x)=>a+Number(x.credit),0))
  assert.equal(jj.lines.filter(l=>l.code==='11181'&&Number(l.debit)===40).length,1)
  record('source',jj.journal.id,jj.journal.reference,jj.sale.id,jj.lines.map(l=>[l.code,l.debit,l.credit]),dr)
  const receiptLink=journal.getByRole('button',{name:/View receipt/})
  await receiptLink.waitFor();await shot('journal')
  await receiptLink.click();await receipt.getByText(/Recorded payment/).waitFor()
  record('receipt',await receipt.innerText());await shot('receipt')
  await p.mouse.click(7,8);await receipt.waitFor({state:'hidden'});assert(await journal.isVisible())
  await p.keyboard.press('Escape');await journal.waitFor({state:'hidden'});assert(await ledgerView.isVisible())
  await ledgerView.getByText('← Back').click();await ledgerView.waitFor({state:'hidden'})
  assert.equal(await search.inputValue(),'11181');assert.equal(await rows.count(),1)
  assert(p.url().includes('trial-balance'))
  await btn('Clear').click()
  record('PASS trace, nested dismissal and return')
 }
 const save=async(label,file)=>{
   const wait=p.waitForEvent('download');await btn(label).click()
   await (await wait).saveAs(out(file))
 }
 const sheet=async file=>{
  await save('Excel',file+'.xlsx')
  const xlsx=require(path.join(root,'client/node_modules/xlsx'))
  const doc=xlsx.readFile(out(file+'.xlsx'))
  return xlsx.utils.sheet_to_json(doc.Sheets[doc.SheetNames[0]],{header:1})
 }
 if(!old)for(const key of [reg,cashier]){
  const name=key.split('/')[1],raw=await open(key)
  assert.equal(raw.rows.length,2)
  for(const [channel,n,revenue] of [['all',4,3120],['hybrid',3,2690],['counter',1,430],['clear',4,3120]]){
    if(channel==='clear')await btn('Clear').click()
    else await p.getByLabel('Channel',{exact:true}).selectOption(channel)
    const scoped=channel==='hybrid'||channel==='counter'
    await sleep(180)
    assert.equal(await rows.count(),scoped?2:3)
    assert.match(await body(),scoped?/PKR.*1 row\b/:/PKR.*2 rows/)
    const file=name+'-'+channel
    const table=await sheet(file)
    assert.equal(table.length,scoped?3:4)
    assert.deepEqual(table.at(-1).slice(1,4),key===reg?[n,revenue,0]:[0,n,revenue])
    record('filtered',file,table.at(-1))
    if(!scoped)continue
    await save('CSV (filtered)',file+'.csv')
    await shot(file)
    await rows.first().click()
    await dialog.getByRole('button',{name:/View receipts/}).click()
    const list=p.getByRole('dialog',{name:/^(Register|Cashier) receipts$/})
    await list.getByText(/Voids 0/).waitFor()
    assert.equal(await list.locator('tbody tr').count(),n)
    await shot(file+'-receipts')
    await list.locator('tbody button').first().click()
    await p.getByText(/Recorded payment/).last().waitFor()
    for(let i=0;i<3;i++){await p.keyboard.press('Escape');await sleep(130)}
    assert.equal(await p.getByRole('dialog').count(),0)
  }
 }
 if(!old){
  const live=await open(x)
  const ix=live.rows.findIndex(r=>r[10]==='CE64F708'),details=live.interims[ix]
  assert.deepEqual([details.counter,details.rider,details.khata,details.paidOut,details.refunds],[430,1000,0,0,0])
  if(mode==='simple')assert.deepEqual([details.invoiced,details.shortage],[1040,40])
  else assert.equal(details.invoiced,undefined)
  await save('PDF','X-report.pdf')
  await rows.filter({hasText:'Uncounted'}).first().click()
  const frame=p.frameLocator('iframe[title="Interim print"]')
  await frame.locator('h1').waitFor()
  const detailText=await frame.locator('body').innerText()
  record('interim X',detailText)
  for(const value of ['Open','Not final','CE64F708','1,650','430','1,000','3,080','Uncounted','Asia/Karachi'])assert(detailText.includes(value))
  assert(!detailText.includes('Closed'))
  await shot('interim');await save('Interim PDF','interim.pdf')
  await p.locator('iframe[title="Interim print"]').evaluate(f=>f.contentWindow.print=()=>window.printed=f.contentDocument.body.innerText)
  await btn('Print interim X').click()
  assert.equal(await p.evaluate(()=>window.printed),detailText)
  const original=await frame.locator('html').evaluate(el=>el.outerHTML)
  const printPage=await browser.newPage()
  await printPage.setContent(original)
  await printPage.pdf({path:out('interim-A4.pdf'),format:'A4'})
  await printPage.pdf({path:out('interim-80mm.pdf'),width:'80mm',height:'215mm'})
  await printPage.close();await dismiss()
  const z=await open('cash_shift/shift-closing-z-report')
  assert.deepEqual(z.rows[0].slice(3,8),[0,1650,1650,0,'closed'])
  await rows.first().click()
  const slip=p.frameLocator('#closing-preview')
  await slip.locator('h1').waitFor()
  const historical=await slip.locator('body').innerText()
  for(const value of ['EBFFD786','4 linked','1,650','Historical closing'])assert(historical.includes(value))
  record('saved Z',historical);await shot('historical');await dismiss()
  if(mode==='simple'){
    await go('/day');await p.getByLabel('Pick date').fill('2026-12-19')
    await p.getByText(/Day 2 · open/i).click();await p.getByText('Counter payments',{exact:true}).first().waitFor()
    await shot('day')
  }
 }
 if(!old){
  for(const slug of ['profit-loss','balance-sheet']){
    const rr=await open('financial/'+slug),pl=slug==='profit-loss'
    const totals=pl?[3120,1320,1800,0,1800]:[3865,2065,0,1800,3865]
    assert.deepEqual(rr.rows.map(r=>r[1]),totals)
    assert((await body()).includes(pl?'57.69%':'Difference PKR 0.00'))
    for(const [label,accounts] of Object.entries(rr.accountsByLine)){
      assert.equal(accounts.reduce((n,a)=>n+Math.round(a.amount*100),0),Math.round(rr.rows.find(r=>r[0]===label)[1]*100))
    }
    await rows.first().click()
    await p.getByRole('button',{name:pl?/41001 ·/:/11181 ·/}).first().waitFor()
    await shot(slug)
    const data=await sheet(slug)
    assert.deepEqual(data.slice(1).filter(r=>rr.rows.some(x=>x[0]===r[0])).map(r=>r[1]),totals)
    await save('PDF',slug+'.pdf');await save('CSV (filtered)',slug+'.csv')
    await p.evaluate(()=>window.print=()=>window.printText=document.body.innerText)
    await btn('Print').click()
    const printed=await p.evaluate(()=>window.printText)
    assert(printed.includes(pl?'1,800.00':'3,865.00'))
    await p.getByRole('button',{name:pl?/41001 ·/:/11181 ·/}).first().click()
    await p.getByText(/Opening 0.00/).last().waitFor()
    await dismiss()
    record('PASS',slug,'components, print, exports, ledger',totals)
  }
 }
 if(!old){
  const movement=await open(ledger)
  assert.equal(movement.rows.length,31)
  await rows.filter({hasText:'PB-UAT-PB-01'}).first().click()
  await btn('View source document').click()
  await p.getByText('Source document · Read-only').waitFor()
  assert((await dialog.innerText()).includes('UAT-PB-01'))
  await shot('source-bill');await dismiss()
  await rows.filter({hasText:'HR-'}).first().click()
  await p.getByText(/View rider receipt/).click()
  await shot('source-handover');await dismiss()
  record('PASS attached bill and rider receipt')
  stage='tenders'
  await go('/accounting?month=2026-12');await p.getByText('UAT differences',{exact:true}).first().waitFor();await sleep(500)
  for(const label of ['UAT rider cash','UAT differences','3,080','2,690','2,650','430','2,065','3,120','1,800','1,320'])assert((await body()).includes(label))
  await p.getByRole('tab',{name:'Sales',exact:true}).click()
  const gross=p.getByTitle('Gross profit and receipts').first()
  await p.getByTitle('Gross profit and receipts').filter({hasText:/1,800/}).first().waitFor()
  await gross.click();await p.getByText(/Gross profit after returns/).first().waitFor();await shot('sales')
  await go('/dashboard/reports');await sleep(330)
  await open('sales/daily-sales-report');await searchKeep()
  async function searchKeep(){
   const search=p.getByRole('searchbox',{name:/report/i}).first()
   await search.fill('2026-12-19');await sleep(330)
   await p.evaluate(()=>{window.print=()=>{window.leaked=true}})
   let downloads=0
   const count=()=>downloads++
   p.on('download',count)
   for(const target of [p.locator('a[href="/inventory"]').first(),btn('Today'),btn('Excel'),btn('Print')]){
    const b=await target.boundingBox(),url=p.url()
    const row=rows.first()
    await row.press('Enter');await dialog.waitFor();await sleep(160)
    const rect=await dialog.boundingBox()
    if(!b||b.y+6>rect.y&&b.x+5>rect.x&&b.x+5<rect.x+rect.width){await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});continue}
    await p.mouse.click(b.x+5,b.y+6);await dialog.waitFor({state:'hidden'});await sleep(160)
    assert.equal(url,p.url());assert.equal(await search.inputValue(),'2026-12-19')
    assert(await row.evaluate(e=>e===document.activeElement));assert(!await p.evaluate(()=>window.leaked));assert.equal(downloads,0)
    record('PASS outside',target.toString())
   }
   p.off('download',count)
   await rows.first().click();await dialog.getByRole('button',{name:'Close',exact:true}).click()
  }
  stage='delay and switching'
  await open(trial)
  const slow='**/reports/data/financial/trial-balance?trace=*'
  const delay=async route=>{const r=await route.fetch();await sleep(950);await route.fulfill({response:r}).catch(()=>{})}
  await p.route(slow,delay)
  await rows.filter({hasText:'11181'}).first().click()
  await p.getByText('Loading…',{exact:true}).last().waitFor()
  await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
  await p.unroute(slow,delay)
  await rows.filter({hasText:'11180'}).first().click();await p.getByText(/Opening 0.00/).last().waitFor();await sleep(1150)
  assert.match(await dialog.innerText(),/11180/);assert(!(await dialog.innerText()).includes('11181'));await dismiss()
  record('PASS late response isolation')
 }
 if(!old&&mode!=='cloud'){
 const navigate=async key=>{await go('/dashboard/reports');await sleep(320);return (await open(key)).rows}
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

 }

 assert.deepEqual(await counts(),baseline)
 record('PASS',mode,'unchanged')
 if(!old&&mode!=='cloud'){
  // Boundary probes only after the unchanged restored-shop evidence is captured.
  stage='isolated variations'
  const {reportTrace}=await load('services/reporting/reportTrace')
  const {rangeBounds,reportSnapshot,resultToCsv}=await load('services/reporting/reportQueryRunner')
  const from='2026-12-01',to='2026-12-23'
  const range=await rangeBounds(tenant,from,to,'postgres')
  const report=(k,a=from,b=to)=>reportSnapshot(...k.split('/'),{tenantId:tenant,branchId:branch,dateFrom:a,dateTo:b,limit:500,offset:0})
  const [real]=await db("select j.id,j.source_id,j.reference from journal_entries j join ledger_entries l on j.id=l.journal_entry_id join accounts a on a.id=l.account_id where a.code='11181'")
  const get=(k,id,t=tenant,b=branch)=>reportTrace(k,id,t,b,range)
  const receipt='sales/receipt-register'
  assert.equal(await get(ledger,real.id,randomUUID()),null)
  assert.equal(await get(receipt,real.source_id,tenant,randomUUID()),null)
  assert.equal(await get(receipt,real.source_id,randomUUID()),null)
  assert(!(await get(ledger,real.id,tenant,randomUUID())).sale)
  for(const key of [reg,cashier]){
   const full=await report(key)
   const csv=resultToCsv(full)
   fs.writeFileSync(out(key.split('/')[1]+'-full.csv'),csv)
   assert(csv.includes('2690')&&csv.includes('430'))
  }
  const [counter]=await db("select * from shop_sales where payment_method='Cash' limit 1")
  const id=randomUUID(),dup=randomUUID()
  await sql.query("insert into journal_entries(id,tenant_id,date,reference,status,source_module,source_id) values($1,$2,'2026-12-19',$3,'Posted','Hybrid',$4)",[dup,tenant,real.reference,randomUUID()])
  assert(!(await get(ledger,dup)).sale)
  assert.equal((await get(ledger,real.id)).sale.id,real.source_id)
  record('PASS wrong tenant and branch, identical journal references and missing source')
  const extra=randomUUID()
  await sql.query("insert into users(id,tenant_id,username,name,role) values($1,$2,'scope25','Second cashier','pos_cashier')",[extra,tenant])
  await sql.query("insert into shop_sales(id,tenant_id,branch_id,terminal_id,user_id,created_at,sale_number,payment_method,subtotal,tax_total,grand_total,total_paid) values($1,$2,$3,$4,$5,'2026-12-19','RT25-SECOND','Cash',93,0,93,93)",[id,tenant,branch,terminal.id,extra])
  const split=await report(cashier)
  const other=split.rows.findIndex(r=>r[0]==='scope25')
  assert(other>=0)
  const list=await get(cashier,split.rowRefs[other])
  assert.deepEqual(list.receipts.map(s=>s.id),[id])
  const grouped=await report(reg)
  assert(grouped.rows.some(r=>r[1]===2&&r[2]===523))
  await sql.query("update shop_sales set terminal_id=null,user_id=null where id=$1",[id])
  for(const key of [reg,cashier]){
    const unknown=await report(key)
    assert(unknown.rows.some(r=>r.at(-1)==='Unknown'&&r.includes(93)))
  }
  record('PASS two cashiers sharing terminal, unknown actor with no terminal and full CSV')
  const before=await report('financial/balance-sheet','2026-12-01','2026-12-18')
  const after=await report('financial/balance-sheet',from,'2026-12-19')
  record('cutoffs',before.rows,after.rows)
  assert.equal(after.rows[0][1],3865)
  assert((before.rows[0]?.[1]??0)!==3865)
  const changed=await db("update journal_entries set date='2026-11-15 12:00:00' where id=(select l.journal_entry_id from ledger_entries l join accounts a on l.account_id=a.id where a.code='41001' and l.credit=430 limit 1) returning id")
  assert.equal(changed.length,1)
  assert.equal((await report('financial/profit-loss')).rows[0][1],2690)
  assert.equal((await report('financial/profit-loss','2026-11-01','2026-11-30')).rows[0][1],430)
  assert.equal((await report('financial/balance-sheet')).rows[3][1],1800)
  const prior=await report(trial)
  const cash=prior.rows.findIndex(r=>r[0]==='11101')
  const account=await get(trial,prior.rowRefs[cash])
  assert.equal(+account.account.opening,430);assert.equal(+account.account.closing,3080)
  record('PASS cutoff and prior period ledger',account.account.opening,account.account.closing)
  const access=await sql.query("insert into users_branches(user_id,branch_id) select id,$1 from users where tenant_id=$2 and username=$3 on conflict do nothing",[branch,tenant,owner.username])
  assert.equal(access.rowCount,1)
  const denied=p.waitForResponse(r=>r.url().includes('/reports/data/financial/trial-balance?'))
  await go('/dashboard/reports/financial/trial-balance'+period)
  assert.equal((await denied).status(),403);await sleep(330)
  assert.equal(await rows.count(),0);await shot('denied')
  record('PASS assigned-branch restriction on shop-wide reports')
 }


}
main().catch(async e=>{record('FAIL',stage,e.name,String(e.message).split('\n')[0].slice(0,170));if(p){await p.screenshot({path:out('failure.png')}).catch(()=>{});record((await p.locator('body').innerText()).slice(0,190))}process.exitCode=1}).finally(async()=>{if(browser)await browser.close();if(server)server.close();await sql.end();process.exit(process.exitCode||0)})
