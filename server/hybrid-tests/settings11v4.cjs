// Only for isolated PostgreSQL fixtures. Use signed-in pages, no printer or device jobs.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const xlsx=require(path.resolve(__dirname,'../../client/node_modules/xlsx'));
module.exports=async function exercise({page,mode,dir,kind,items=[],base,change,branch,tenant,login,device}){
  assert(process.env.PROOF_DATA_DIR?.includes('myshop-hybrid-synth-'));
  fs.mkdirSync(dir,{recursive:true});
  const out=id=>path.join(dir,mode+'-'+kind+'-'+id);
  const log=obj=>fs.appendFileSync(out('checks.jsonl'),JSON.stringify(obj)+'\n');
  let browser,step='launch';
  try{
    if(!page){
      assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base));
      browser=await require('playwright').chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
      page=await browser.newPage({timezoneId:items.zone,acceptDownloads:true,viewport:{width:1920,height:1080},serviceWorkers:'block'});
      await page.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      if(mode==='network'){assert(device);await page.setExtraHTTPHeaders({'x-myshop-device-id':device})}
      await page.addInitScript(()=>{window.print=()=>window.proof=Array.from(document.querySelectorAll('table.table-modern tbody tr'),r=>Array.from(r.cells,c=>c.firstChild?.textContent??''))});
      await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch);
      await page.fill('#login-username','owner-'+tenant);
      await page.fill('#login-password',login);
      await page.press('#login-password','Enter');
    }
    page.setDefaultTimeout(10000);
    const btn=name=>page.getByRole('button',{name,exact:true}).first();
    const nav=async()=>{await page.getByText('Reports',{exact:true}).first().click({timeout:18000});await search().waitFor()};
    const search=()=>page.getByPlaceholder(/^Search \d+ reports/);
    const save=async(label,id)=>{
      const [file]=await Promise.all([page.waitForEvent('download'),btn(label).click()]);
      await file.saveAs(out(id));
      if(id.endsWith('xlsx')||id.endsWith('csv')){
        const wb=xlsx.readFile(out(id),{raw:true,codepage:65001});
        return xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,defval:''});
      }
    };

    await page.getByText('Reports',{exact:true}).first().waitFor({timeout:20000})

    step='signed role'
    if(process.env.R9_PACED) await page.waitForTimeout(1400)
    const route='/api/shop/corrections/requests'
    const promise=page.waitForRequest(r=>new URL(r.url()).pathname===route)
    await page.goto(base+'/approvals?org_id='+tenant+'&branch_id='+branch)
    const request=await promise
    const original=await request.response()
    assert.equal(original.status(),200)
    if(process.env.R9_PACED) await page.waitForTimeout(1400)
    const allow=['authorization','x-branch-id','x-myshop-device-id','x-tenant-id','x-org-id','x-device-id','x-shop-id']
    const headers=Object.fromEntries(Object.entries(request.headers()).filter(([k])=>allow.includes(k)))

    if(kind==='daily'){
      step='linked product'
      const skus=base+'/api/shop/products'
      const item=skus+'/'+items.milk
      const check=async hidden=>{
        const result=await page.request.get(skus,{headers})
        assert.equal(result.status(),200)
        const data=await result.json()
        const list=Array.isArray(data)?data:data.products||data.data
        assert.equal(list.some(x=>x.id===items.milk),!hidden)
        const state=await page.request.get(item+'/delete-status',{headers})
        assert.equal(state.status(),200)
        assert.equal((await state.json()).canDelete,false)
        const refusal=await page.request.delete(item,{headers})
        assert.equal(refusal.status(),400)
        log({actor:'owner',item:items.milk,hidden,canDelete:false,deleteStatus:400})
      }
      await check(false)
      for(const hidden of [true,false]){
        const response=await page.request.put(item,{headers,data:{sales_deactivated:hidden}})
        assert.equal(response.status(),200)
        assert.equal((await response.json()).data.sales_deactivated,hidden)
        await check(hidden)
        await change(hidden)
      }
      const url=name=>base+'/settings/'+name+'?org_id='+tenant+'&branch_id='+branch
      await page.addInitScript(()=>{
        if(location.protocol!=='http:')return
        const state=()=>JSON.parse(sessionStorage.getItem('pc-lab')||'{"receiptPrinter":null,"paperWidth":80,"copies":1,"printMethod":"dialog"}')
        window.electronAPI={
          printDocumentGuarded:async()=>{throw Error('No device output in fixture')},
          listPrinters:async()=>['LocalPaper','SyntheticPDF'].map(name=>({name,displayName:name,isDefault:sessionStorage.getItem('default-lab')===name,isFile:name==='SyntheticPDF'})),
          getDeviceSettings:async()=>state(),
          setDeviceSettings:async v=>{const next={...state(),...v};sessionStorage.setItem('pc-lab',JSON.stringify(next));return next}
        }
      })
      const loginAgain=async name=>{
        await page.fill('#login-username','owner-'+tenant)
        await page.fill('#login-password',login)
        await page.press('#login-password','Enter')
        await page.getByRole('button',{name:/account menu/}).first().waitFor()
        await navigate(name)
      }
      const navigate=name=>page.evaluate(url=>{history.pushState({},'',url);window.dispatchEvent(new PopStateEvent('popstate'))},url(name))
      const slot=page.getByTestId('printer-slot')
      const card=page.getByTestId('this-pc-printer')
      const printer=card.locator('select').nth(0)
      const width=card.locator('select').nth(1)
      const method=card.locator('select').nth(2)
      const assertPrinter=async (terminal,expected)=>{
        step=terminal+' '+expected
        await card.waitFor()
        await slot.filter({hasText:expected}).waitFor()
        const actual=await slot.innerText()
        const title=await slot.getAttribute('title')
        assert.equal(actual.trim(),expected)
        assert.equal(await printer.locator('option[value="SyntheticPDF"]').evaluate(e=>({disabled:e.disabled,copy:e.textContent})).then(o=>{log(o);return o.disabled}),true)
        assert(await btn('Open drawer (test)').evaluate(e=>e.disabled))
        assert.equal(await page.locator('#printers-copies').inputValue(),'1')
        assert.equal(await page.locator('#printers-name').inputValue(),'')
        await page.getByText(/Saved for the whole shop/).first().waitFor()
        log({actor:'owner',terminal,expected,actual,title,receipt:await printer.inputValue(),width:await width.inputValue(),method:await method.inputValue(),fileDisabled:true,drawerDisabled:true,shopPrinter:'',copies:1})
      }
      await page.goto(url('printers'))
      await loginAgain('printers')
      await assertPrinter('A','Printer not set')
      assert.equal(await width.inputValue(),'80')
      assert.equal(await method.inputValue(),'dialog')
      await printer.selectOption('LocalPaper')
      await slot.filter({hasText:'Printer LocalPaper'}).waitFor()
      await method.selectOption('silent')
      await width.selectOption('58')
      await page.waitForFunction(()=>JSON.parse(sessionStorage.getItem('pc-lab')).paperWidth===58)
      await page.reload()
      await loginAgain('printers')
      await assertPrinter('A','Printer LocalPaper')
      assert.equal(await method.inputValue(),'silent')
      assert.equal(await width.inputValue(),'58')
      await page.screenshot({path:out('terminal-a.png')})
      const saved=await page.evaluate(()=>sessionStorage.getItem('pc-lab'))
      if(mode==='network'){
        assert.notEqual(device,items.second)
        await page.setExtraHTTPHeaders({'x-myshop-device-id':items.second})
      }
      log({terminal:'B',mode,separateHeader:mode==='network',differentProfiles:'simulated local configuration'})
      await page.evaluate(()=>{sessionStorage.removeItem('pc-lab');sessionStorage.setItem('default-lab','SyntheticPDF')})
      await page.reload()
      await loginAgain('printers')
      await assertPrinter('B','System default · File printer')
      assert.equal(await width.inputValue(),'80')
      assert.equal(await method.inputValue(),'dialog')
      await page.screenshot({path:out('terminal-b.png')})
      await page.evaluate(()=>sessionStorage.setItem('default-lab','LocalPaper'))
      await page.reload()
      await loginAgain('printers')
      await assertPrinter('B','Printer LocalPaper')
      assert.equal(await printer.inputValue(),'')
      await page.evaluate(()=>sessionStorage.setItem('pc-lab',JSON.stringify({receiptPrinter:'Retired',paperWidth:80,printMethod:'dialog'})))
      await page.reload()
      await loginAgain('printers')
      await assertPrinter('B','Printer unavailable')
      if(mode==='network')await page.setExtraHTTPHeaders({'x-myshop-device-id':device})
      await page.evaluate(v=>sessionStorage.setItem('pc-lab',v),saved)
      await page.reload()
      await loginAgain('printers')
      await assertPrinter('A','Printer LocalPaper')
      assert.equal(await printer.inputValue(),'LocalPaper')
      assert.equal(await width.inputValue(),'58')
      step='owner idle'
      await navigate('users')
      await page.getByText(/idle minutes .*0 = never/).first().waitFor()
      log({actor:'owner',idleZero:'never',path:new URL(page.url()).pathname})
      for(const section of ['pos','backup','data','terminals','accounting','about','mobile','delivery','voice']){
        step='settings '+section
        await navigate(section)
        await page.getByRole('button',{name:/account menu/}).first().waitFor()
        await page.waitForTimeout(900)
        const snapshot=await page.evaluate(()=>({page:location.pathname,tabs:[...document.querySelectorAll('[role=tab]')].map(e=>e.textContent),titles:[...document.querySelectorAll('h1,h2,h3')].map(e=>e.textContent).slice(-10),idle:document.body.innerText.includes('0 = never'),overflow:document.documentElement.scrollWidth>innerWidth}))
        log({actor:'owner',section,...snapshot})
        const excluded=(section==='terminals'&&mode==='simple')||['mobile','delivery','voice'].includes(section)
        assert.equal(snapshot.page,excluded?'/settings/profile':'/settings/'+section)
        assert.equal(snapshot.overflow,false)
        if(section==='backup'){
          const tab=page.getByRole('tab',{name:'Backup History'})
          if(await tab.count()){await tab.first().click();await page.waitForTimeout(500);log({historyOpened:true})}
        }
      }
      return
    }
    if(kind==='queues'){
      const key='?org_id='+tenant+'&branch_id='+branch
      const loginAs=async (p,user)=>{
        await p.goto(base+'/'+key)
        await p.fill('#login-username',user+'-'+tenant)
        await p.fill('#login-password',login)
        await p.press('#login-password','Enter')
        await p.getByRole('button',{name:/account menu/}).first().waitFor()
      }
      const queue=page.getByRole('list',{name:'Waiting for approval'})
      await queue.getByText(/Check split receipt/).waitFor()
      assert.equal(await page.getByText(/Held offline sales/).count(),0)
      await page.screenshot({path:out('pending.png')})
      const other=await browser.newPage({serviceWorkers:'block'})
      await other.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
      if(mode==='network')await other.setExtraHTTPHeaders({'x-myshop-device-id':device})
      step='cashier login'
      await loginAs(other,'cash')
      await other.goto(base+'/approvals'+key)
      await other.getByText(/Check split receipt/).first().waitFor()
      assert.equal(await other.getByText('Reject…',{exact:true}).count(),0)
      for(const p of [page,other])await p.evaluate(()=>{window.marks=[];window.addEventListener('shop:realtime',e=>{if(e.detail.marker)window.marks.push(e.detail.marker)})})
      await change()
      for(const p of [page,other])await p.waitForFunction(()=>window.marks.length>0)
      step='503 retry'
      await page.route('**/shop/corrections/requests?*',r=>r.fulfill({status:503,json:{error:'Synthetic failure'}}),{times:1})
      await page.reload()
      await page.getByText(/Could not load requests/).first().waitFor()
      await btn('Retry').click()
      await queue.getByText(/Check split receipt/).waitFor()
      await btn('Reject…').click()
      await page.fill('#reject-why','Receipt matches original')
      await btn('Reject request').click()
      await page.getByText('No correction requests are waiting').waitFor()
      assert.deepEqual(await other.evaluate(()=>window.marks),['authorized'])
      await other.reload()
      await other.getByText('Receipt matches original').waitFor()
      await other.screenshot({path:out('history.png')})
      const denied=await page.request.get(request.url(),{headers:{...headers,authorization:'Bearer expired-fixture'}})
      assert([401,403].includes(denied.status()))
      step='sign out'
      await page.getByRole('button',{name:/account menu/}).first().click()
      await page.getByText('Sign out',{exact:true}).first().click()
      await page.locator('#login-username').waitFor()
      await other.close()
      log({dual:'owner cashier',history:'rejected',unavailableRetry:503,denied:denied.status(),signedOut:true})
      return
    }
    if(kind==='grid'||kind==='payroll'){
      const owner=page
      const query='?org_id='+tenant+'&branch_id='+branch
      for(const who of ['owner','cash','acct']){
        step='role '+who
        let head=headers
        if(who!=='owner'){
          const p=await browser.newPage({viewport:{width:1280,height:820},serviceWorkers:'block',acceptDownloads:true})
          await p.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
          if(mode==='network')await p.setExtraHTTPHeaders({'x-myshop-device-id':device})
          p.setDefaultTimeout(16000)
          await p.goto(base+'/'+query)
          await p.fill('#login-username',who+'-'+tenant)
          await p.fill('#login-password',login)
          const capture=p.waitForRequest(r=>new URL(r.url()).pathname.startsWith('/api/shop/') && !!r.headers().authorization)
          await p.press('#login-password','Enter')
          await p.getByRole('button',{name:/account menu/}).first().waitFor()
          head=Object.fromEntries(Object.entries((await capture).headers()).filter(([k])=>allow.includes(k)))
          page=p
        }
        if(kind==='payroll'){
          const post=async(path,data,ok=true)=>{
            const r=await page.request.post(base+'/api/shop/expenses/'+path,{headers:head,data})
            const result=await r.json()
            log({actor:who,path,status:r.status(),ok,reason:result.error,created:result.created,waiting:result.waiting})
            if(ok)assert(r.ok(),result.error||path);else assert(r.status()>=400&&r.status()<500)
            return result
          }
          if(who==='owner'){
            const source={categoryId:items.cat,amount:31,payeeName:'Payroll11',frequency:'monthly',paymentAccountId:items.bank,paymentMethod:'BANK',nextRunDate:'2026-08-31'}
            const reminder=await post('recurring',source)
            const schedule=await post('recurring',{...source,autoGenerate:true})
            const get=async id=>(await (await page.request.get(base+'/api/shop/expenses/recurring/list',{headers:head})).json()).find(x=>x.id===id)
            assert.equal((await get(reminder.id)).autoGenerate,false)
            const skip={id:schedule.id,date:source.nextRunDate,confirmed:true,action:'skip',reason:'No August payroll'}
            await post('recurring/change',skip)
            await post('recurring/change',skip,false)
            assert.equal((await get(schedule.id)).nextRunDate,'2026-09-30')
            await post('recurring/change',{...skip,date:'2026-09-30',action:'future',amount:39,endDay:'2026-10-31'})
            const run=day=>post('recurring/process-due',{upToDate:day})
            const retry=await Promise.all([run('2026-09-30'),run('2026-09-30')])
            assert.equal(retry[0].created+retry[1].created,1)
            assert.equal((await get(schedule.id)).nextRunDate,'2026-10-31')
            assert.equal((await run('2026-11-30')).created,1)
            assert.equal((await run('2026-11-30')).created,0)
            assert.equal((await get(reminder.id)).nextRunDate,'2026-08-31')
            assert.equal((await get(schedule.id)).ended,true)
          }else if(who==='cash'){
            await post('recurring/process-due',{},false)
            await post('categories',{name:'Denied'},false)
            await page.close()
          }
          if(who!=='cash'){
            await page.goto(base+'/expenses'+query)
            await btn('All').click()
            await page.getByLabel('Search expenses',{exact:true}).fill('Payroll11')
            await page.waitForTimeout(1200)
            await page.getByText(/Payroll11/).first().waitFor()
            const rows=await save('Export CSV',who+'-history.csv')
            log({actor:who,rows})
            assert.equal(rows.length,3)
            assert.deepEqual(rows.slice(1).map(r=>r[0]).sort(),['2026-09-30','2026-10-31'])
            assert(rows.slice(1).every(r=>+r[3]===39&&r[9]==='Payroll11'))
            await page.screenshot({path:out(who+'-expense.png')})
          }
          continue
        }
        const codes={}
        for(const path of ['accounting/accounts','accounting/journal-entries?limit=10','expenses/receipt-review']){
          const result=await page.request.get(base+'/api/shop/'+path,{headers:head})
          codes[path]=result.status()
          const expected=who==='cash'||(path==='expenses/receipt-review'&&who!=='owner')?403:200
          log({who,path,expected,actual:result.status()})
          assert.equal(result.status(),expected)
        }
        if(who!=='cash'){
          const loginPage=page
          for(const kind of ['accounts','expenses']){
            step=who+' '+kind
            await page.goto(base+(kind==='accounts'?'/accounting':'/expenses')+query)
            if(kind==='accounts'){
              await page.getByText('Advanced (ledger)',{exact:true}).first().click()
              await page.getByRole('tab',{name:'Chart of accounts'}).first().click()
            }
            const search=page.getByLabel('Search '+kind,{exact:true})
            await search.waitFor()
            const print=btn('Print '+kind)
            const exportLabel=kind==='accounts'?'Export accounts':'Export CSV'
            await page.evaluate(()=>{
              window.printJobs=[]
              const append=Node.prototype.appendChild
              Node.prototype.appendChild=function(n){
                const v=append.call(this,n)
                if(n.tagName==='IFRAME'&&n.contentWindow)n.contentWindow.print=()=>window.printJobs.push(Array.from(n.contentDocument.querySelectorAll('tr'),r=>Array.from(r.cells,c=>c.textContent)))
                return v
              }
            })
            await search.fill('ABSENT-_11')
            await page.waitForTimeout(800)
            assert(await print.isDisabled())
            await search.press('Escape')
            if(await search.inputValue()!=='')await search.fill('')
            await page.waitForTimeout(800)
            const needle=kind==='accounts'?'61002':'Journey11'
            for(const [width,value] of [[1280,''],[960,needle]]){
              await page.setViewportSize({width,height:820})
              if(value)await search.fill(value)
              await page.waitForTimeout(850)
              if(kind==='expenses')await page.getByText('Journey11',{exact:true}).first().waitFor()
              await print.press('Enter')
              const printed=await page.evaluate(()=>window.printJobs.at(-1))
              const file=who+'-'+kind+'-'+width
              const csv=await save(exportLabel,file+'.csv')
              assert(printed?.length>1)
              log({who,kind,width,value,printed,csv})
              assert.deepEqual(csv,printed)
              assert(printed.slice(1).some(r=>r.includes(needle)))
              if(value)assert(printed.slice(1).every(r=>r.includes(needle)))
              await page.screenshot({path:out(file+'.png')})
            }
            await page.setViewportSize({width:1280,height:820})
          }
        }
        if(who==='owner')continue
        if(who==='cash'){
          for(const target of ['/dashboard/reports','/accounting','/expenses','/inventory']){
            await page.goto(base+target+query)
            await page.waitForURL(url=>url.pathname!==target)
            await page.getByRole('button',{name:/account menu/}).first().waitFor()
            for(const label of ['Search ledger','Search accounts','Search expenses'])assert.equal(await page.getByLabel(label,{exact:true}).count(),0)
            log({who,target,redirected:new URL(page.url()).pathname})
          }
          await page.context().close()
        }
      }
      return
    }
    if(kind==='ledger'){
      step='menu'
      await page.getByText('Accounting',{exact:true}).first().click()
      await page.getByText('Advanced (ledger)',{exact:true}).first().click()
      await page.getByText('Journal entries',{exact:true}).first().click()
      const search=page.getByLabel('Search ledger',{exact:true})
      const sort=page.getByLabel('Sort ledger entries',{exact:true})
      const view=page.getByLabel('Ledger results',{exact:true})
      await search.waitFor()
      step='source'
      await search.fill(items.source)
      await sort.selectOption('reference-asc')
      const sourceLink=view.locator('a[href$="'+items.ref+'"]').first()
      await sourceLink.waitFor({timeout:30000})
      await sourceLink.click()
      await page.waitForURL('**/accounting/source/**')
      await page.goBack()
      await search.waitFor()
      log({returnedSearch:await search.inputValue(),sort:await sort.inputValue(),expected:items.source})
      assert.equal(await search.inputValue(),items.source)
      assert.equal(await sort.inputValue(),'reference-asc')
      step='equal timestamps'
      await sort.selectOption('date-desc')
      await search.fill('BOUND-')
      await page.getByText(items.ordered[0],{exact:true}).first().waitFor({timeout:30000})
      await view.focus()
      await view.press('End')
      await page.getByText(items.ordered.at(-1),{exact:true}).first().waitFor({timeout:20000})
      const size=await view.locator('[data-register-row]').count()
      assert(size>0&&size<=600)
      const csv=await save('Export CSV','ledger.csv')
      const refs=csv.slice(1).map(x=>x[0])
      assert.equal(refs.length,10002)
      assert.deepEqual(refs.filter((_,i)=>!(i%2)),items.ordered)
      assert.deepEqual(refs.filter((_,i)=>i%2),items.ordered)
      log({equalTimestamp:5001,boundary:[refs[998],refs[1000]],rendered:size,export:refs.length})
      await page.screenshot({path:out('end.png')})
      return
    }
    if(kind==='closing'||kind==='dated'){
      const dated=kind==='dated'
      if(dated){
      const key='?org_id='+tenant+'&branch_id='+branch
      const loginAs=async (p,user)=>{
        await p.goto(base+'/'+key)
        await p.fill('#login-username',user+'-'+tenant)
        await p.fill('#login-password',login)
        await p.press('#login-password','Enter')
        await p.getByRole('button',{name:/account menu/}).first().waitFor()
      }

      const other=await browser.newPage({serviceWorkers:'block'})
      await other.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
      if(mode==='network')await other.setExtraHTTPHeaders({'x-myshop-device-id':device})
      const req=other.waitForRequest(r=>new URL(r.url()).pathname===route)
      await loginAs(other,'cash')
      await other.goto(base+'/approvals'+key)
      const h=Object.fromEntries(Object.entries((await req).headers()).filter(([k])=>allow.includes(k)))
      const url=base+'/api/shop/reports/data/cash_shift/'
      for(const [slug,expected] of [['interim-shift-report-x-report',403],['shift-closing-z-report',403]]){
        const result=await other.request.get(url+slug+'?from='+items.date+'&to='+items.date+'&closingId='+items.ids[0],{headers:h})
        log({actor:'cash',slug,status:result.status(),date:items.date})
        assert.equal(result.status(),expected)
      }
      await other.close()
      }

      for(const [tab,slug] of [['Closing','shift-closing-z-report'],['Interim','interim-shift-report-x-report']]){
      step='closing menu '+tab
      if(tab==='Interim')await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch)
      await nav()
      await search().fill(tab)
      await page.locator('a[href*="'+slug+'"]').first().click()
      if(dated)await btn('This month').click()
      const rows=page.getByText('View closing report',{exact:true})
      await rows.nth(1).waitFor()
      assert.equal(await rows.count(),2)
      for(const zoom of ['100%','125%']){
        await page.evaluate(v=>document.body.style.zoom=v,zoom)
        for(const [i,amount] of [1650,3080].entries()){
          step='closing '+zoom+' '+amount
          const row=page.locator('tbody tr').filter({hasText:new RegExp(i?'3,?080':'1,?650')}).first()
          const action=row.getByText('View closing report')
          assert(await action.isVisible())
          const data=await row.locator('td').allInnerTexts()
          if(dated){assert.equal(data[8],items.date);if(!i)assert(data[0].includes(items.date)&&!data[1].includes(items.date))}
          assert(data[2].includes('cash-'))
          for(const j of [3,4,5])assert.equal(Number(data[j].replace(/[^0-9.]/g,'')),amount)
          assert.equal(Number(data[6].replace(/[^0-9.]/g,'')),0)
          assert(data[7].toLowerCase().includes('closed'))
          await row.scrollIntoViewIfNeeded()
          const y=await row.evaluate(r=>r.getBoundingClientRect().top)
          if(dated?!i:i)await row.press('Enter');else await action.click()
          await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(e=>e.innerText==='Reprint'&&!e.disabled))
          const frame=page.locator('#closing-preview')
          assert.equal(await frame.getAttribute('data-shift'),items.ids[i])
          await frame.evaluate(f=>{window.target=[];f.contentWindow.print=()=>window.target.push(f.dataset.shift)})
          await btn('Reprint').click()
          await page.waitForFunction(()=>window.target.length)
          assert.deepEqual(await page.evaluate(()=>window.target),[items.ids[i]])
          await page.screenshot({path:out(tab+zoom.slice(0,3)+'-'+amount+'.png')})
          await page.keyboard.press('Escape')
          await frame.waitFor({state:'detached'})
          const back=await row.evaluate(r=>r.getBoundingClientRect().top)
          log({tab,zoom,amount,data,y,back,selected:items.ids[i],date:items.date,action:(dated?!i:i)?'enter':'click',escape:true,print:1})
          assert(Math.abs(y-back)<2)

        }
      }
      }
      return
    }
    if(kind==='daily'){
      step='dashboard recovery'
      const route='**/shop/dashboard/daily-activity*'
      let failures=0
      await page.route(route,r=>{failures++;return r.fulfill({status:503,json:{error:'Synthetic failure'}})})
      await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch)
      const sales=page.getByTestId('kpi-sales-today'),people=page.getByTestId('kpi-unique-customers')
      await sales.waitFor()
      await page.waitForTimeout(1250)
      assert(failures>0)
      for(const field of [sales,people])assert.equal(await field.innerText(),'—')
      await page.screenshot({path:out('unavailable.png')})
      await page.unroute(route)
      const result=page.waitForResponse(r=>r.url().includes('/dashboard/daily-activity')&&r.status()===200)
      await page.reload()
      const body=await (await result).json()
      await sales.getByText(String(body.salesToday),{exact:true}).or(page.getByText('Sales today',{exact:true})).first().waitFor()
      await page.waitForFunction(()=>document.querySelector('[data-testid="kpi-sales-today"]')?.textContent==='1')
      assert.equal(body.salesToday,1)
      assert.equal(await people.innerText(),String(body.uniqueCustomersToday))
      log({actor:'owner',failures,unavailable:['—','—'],recovered:body})
      await page.screenshot({path:out('recovered.png')})
      return
    }
    if(kind==='expense9'){
    await page.goto(base+'/expenses?org_id='+tenant+'&branch_id='+branch)
    let uploads=0,creates=0
    page.on('response',r=>{
      const path=new URL(r.url()).pathname
      if(path.includes('expenses')&&r.request().method()==='POST'){
        if(path.includes('upload-attachment'))uploads++
        if(path.endsWith('/expenses'))creates++
        log({kind:path.includes('upload')?'upload':'submission',status:r.status()})
      }
    })
    const image=await page.evaluate(()=>document.createElement('canvas').toDataURL().split(',')[1])
    const file={name:'receipt.png',mimeType:'image/png',buffer:Buffer.from(image,'base64')}
    const browse=()=>page.getByRole('button',{name:/Add expense/i}).first().click()
    await browse()
    const receipt=page.locator('input[type=file][aria-label="Receipt photo"]')
    await receipt.setInputFiles(file)
    await page.getByAltText('Receipt preview').waitFor()
    await page.getByRole('button',{name:'Cancel',exact:true}).last().click()
    assert.equal(uploads,0);await change()
    await browse()
    const form=page.locator('form').filter({has:receipt})
    await form.locator('input[type=number]').fill('25')
    const head=form.locator('select').first()
    assert.equal(await head.inputValue(),'')
    await head.selectOption({index:1})
    const bank=form.locator('#expense-pay-from')
    const id=await bank.locator('option').filter({hasText:'HBL'}).first().getAttribute('value')
    assert(id);await bank.selectOption(id)
    await form.getByPlaceholder('bill / receipt no.').fill('BATCH9-LAB')
    await form.getByPlaceholder(/K-Electric/).fill('Synthetic power')
    await form.getByPlaceholder(/Generator fuel/).fill('Electric supply')
    await receipt.setInputFiles(file);await receipt.setInputFiles(file)
    await page.getByAltText('Receipt preview').waitFor()
    await page.screenshot({path:out('preview.png')})
    await page.route('**/expenses/upload-attachment?receipt=1',r=>r.fulfill({status:503,json:{error:'Synthetic upload refusal'}}),{times:1})
    const submit=form.locator('button[type=submit]')
    await submit.click()
    await form.getByRole('alert').waitFor()
    await change()
    await submit.click()
    await page.getByText('BATCH9-LAB',{exact:true}).first().waitFor()
    assert.equal(creates,1)
    assert.equal(uploads,2)
    await page.reload()
    await page.getByText('BATCH9-LAB',{exact:true}).first().waitFor()
    await page.getByText('View receipt',{exact:true}).first().click()
    await page.waitForFunction(()=>document.querySelector('img[alt="Expense receipt"]')?.naturalWidth>0)
    await page.screenshot({path:out('saved.png')})
    const csv=await save('Export CSV','export.csv')
    assert.equal(csv.length,2)
    assert(csv[1].includes('Synthetic power')&&csv[1].includes('BATCH9-LAB'))
    log({cancel:'no post',firstUpload:'503 no post',retry:creates,readback:true,exported:csv.length-1})

    await change('created')
    step='fresh admin'
    await page.getByRole('button',{name:/account menu/}).first().click()
    await page.getByText('Sign out',{exact:true}).first().click()
    await page.locator('#login-username').waitFor()
    await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch)
    await page.fill('#login-username','owner-'+tenant)
    await page.fill('#login-password',login)
    await page.press('#login-password','Enter')
    await page.getByText('Reports',{exact:true}).first().waitFor()
    await page.goto(base+'/expenses?org_id='+tenant+'&branch_id='+branch)
    await page.getByLabel('Reverse expense BATCH9-LAB').click()
    step='reversal'
    await page.getByPlaceholder(/wrong quantity on line/).fill('Synthetic duplicate entry')
    await btn('Reverse entry').click()
    await page.getByText('Reversed',{exact:true}).first().waitFor()
    await page.reload()
    await page.getByText('Reversed',{exact:true}).first().waitFor()
    await page.screenshot({path:out('reversed.png')})
    log({freshLogin:true,reverse:true,reloaded:true})
    return
    }
    if(kind==='sku9'){
      step='inventory'
      await page.getByText('Inventory',{exact:true}).first().click()
      const select=async name=>{
        await page.getByRole('button',{name:'Edit '+name,exact:true}).first().click()
        const editor=page.getByRole('region',{name:'Edit '+name,exact:true})
        await editor.waitFor()
        return editor
      }
      const changed=[]
      for(const name of ['Milk','Tea']){
        step='edit '+name
        const panel=await select(name)
          if(name==='Milk'){
            await page.setViewportSize({width:1366,height:768})
            const sections=panel.getByRole('navigation',{name:'Form sections'}).getByRole('button')
            assert.equal(await sections.count(),6)
            for(const [i,part] of ['basic','organization','pricing','inventory','attributes','media'].entries()){
              const tab=sections.nth(i)
              await tab.press('Enter')
              await page.waitForTimeout(900)
              const selected=await sections.evaluateAll(a=>a.filter(x=>x.className.includes('bg-violet-100')).map(x=>x.innerText))
              const name=await tab.innerText()
              const state=await panel.locator('#section-'+part).evaluate(e=>{
                const {left,top,right,bottom}=e.getBoundingClientRect()
                return {left,top,right,bottom,visible:top<innerHeight&&bottom>0,width:innerWidth}
              })
              const focused=await tab.evaluate(t=>t===document.activeElement)
              log({part,selected,name,state,focused})
              assert(state.visible)
              assert(focused)
              assert.deepEqual(selected,[name])
              assert.equal(await tab.getAttribute('aria-current'),'location')
            }
            await panel.getByText('Drag one image here',{exact:true}).waitFor()
            for(const width of [1280,1024,900]){
              await page.setViewportSize({width,height:700})
              const overflow=await panel.evaluate(e=>[e.scrollWidth-e.clientWidth,document.documentElement.scrollWidth-innerWidth])
              const save=panel.getByText('Save SKU',{exact:true}).last()
              const rect=await save.boundingBox()
              log({width,overflow,rect})
              assert(rect && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width && rect.y+rect.height<=700)
              assert(overflow.every(n=>n<=1))
              await page.screenshot({path:out('media-'+width+'.png')})
            }
            await page.setViewportSize({width:1366,height:768})
            await sections.first().press('Enter')
            await page.waitForTimeout(750)
          }
        const field=panel.locator('#sku-name')
        assert.equal(await field.inputValue(),name)
        await field.fill(name+' updated')
        if(name==='Milk')await btn('Stock').click()
      }
      for(const name of ['Tea','Milk']){
        step='save '+name
        const panel=page.getByRole('region',{name:'Edit '+name,exact:true})
        if(name==='Milk')await page.getByLabel('Open items').getByRole('button',{name:/· Milk/}).first().press('Enter')
        assert.equal(await panel.locator('#sku-name').inputValue(),name+' updated')
          if(name==='Tea'){
            const drop=async route=>route.request().method()==='PUT'?route.fulfill({status:409,json:{error:'Fixture edition conflict'}}):route.continue()
            const pattern='**/shop/products/'+items.tea+'*'
            await page.route(pattern,drop)
            const rejected=page.waitForResponse(r=>r.request().method()==='PUT'&&r.status()===409)
            await panel.getByText('Save SKU',{exact:true}).last().click()
            await rejected
            await page.unroute(pattern,drop)
            await page.waitForTimeout(500)
            assert.equal(await panel.locator('#sku-name').inputValue(),'Tea updated')
            await page.screenshot({path:out('refused.png')})
            log({refused:true,preserved:true})
          }
        const result=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().includes('/shop/products/'+items[name.toLowerCase()]))
        await panel.getByText('Save SKU',{exact:true}).last().click()
        const code=(await result).status()
        log({name,code});assert.equal(code,200)
        await panel.waitFor({state:'hidden'})
        changed.push(name+' updated')
      }
      await page.reload()
      for(const name of changed)await page.getByText(name,{exact:true}).first().waitFor()
      await page.screenshot({path:out('reload.png')})
      log({saved:changed,reload:true})
      return
    }
    const held=await page.request.get(base+'/api/shop/held-sales',{headers})
    assert([403,404].includes(held.status()))
    log({unauthorizedHeld:held.status(),corrections:original.status()})
    await page.goto('about:blank')
    await page.goBack()
    await page.getByText('Reports',{exact:true}).first().waitFor()
    await page.reload()
    await page.getByText('Reports',{exact:true}).first().waitFor()
    await page.screenshot({path:out('signed.png')})
    log({back:true,refresh:true,paced:!!process.env.R9_PACED})
  }catch(e){
    log({stage:step,error:String(e.message).split('\n')[0].slice(0,110)})
    if(page&&!page.isClosed()&&!page.url().includes('login'))await page.screenshot({path:out('inspect.png')})
    throw e
  }finally{if(browser)await browser.close()}
}
