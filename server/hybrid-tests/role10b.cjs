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
    if(kind==='ledger'){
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
        const codes={}
        for(const path of ['accounting/accounts','accounting/journal-entries?limit=10','expenses/receipt-review']){
          const result=await page.request.get(base+'/api/shop/'+path,{headers:head})
          codes[path]=result.status()
          const expected=who==='cash'||(path==='expenses/receipt-review'&&who!=='owner')?403:200
          log({who,path,expected,actual:result.status()})
          assert.equal(result.status(),expected)
        }
        if(who==='owner')continue
        if(who==='cash'){
          for(const target of ['/dashboard/reports','/accounting','/expenses','/inventory']){
            await page.goto(base+target+query)
            await page.waitForURL(url=>url.pathname!==target)
            await page.getByRole('button',{name:/account menu/}).first().waitFor()
            assert.equal(await page.getByLabel('Search ledger',{exact:true}).count(),0)
            log({who,target,redirected:new URL(page.url()).pathname})
          }
          await page.context().close()
        }
      }
      await page.getByText('Reports',{exact:true}).first().waitFor()
      await nav()
      await page.getByPlaceholder(/^Search [0-9]+ reports/).fill('Trial Balance')
      await page.getByText(/Trial Balance/i).first().waitFor()
      await page.getByPlaceholder(/^Search [0-9]+ reports/).press('Control+a')
      await page.getByPlaceholder(/^Search [0-9]+ reports/).press('Backspace')
      assert.equal(await page.getByPlaceholder(/^Search [0-9]+ reports/).inputValue(),'')
      log({actor:'accountant',report:'Trial Balance',keyboardReset:true})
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
      step='recoverable report states'
      const states=[]
      const empty=view.getByText('No journal entries match these filters',{exact:true})
      const alert=view.getByRole('alert')
      await search.fill('SYNTHETIC-ABSENT-R10')
      await empty.waitFor()
      assert.equal(await alert.count(),0)
      states.push('empty')
      await page.getByLabel('Date from',{exact:true}).fill('2026-12-23')
      await page.getByLabel('Date to',{exact:true}).fill('2026-12-19')
      await alert.getByText(/Check the date range/).or(alert.filter({hasText:'Check the date range'})).first().waitFor()
      assert.equal(await empty.count(),0)
      states.push('reversed')
      await page.getByRole('button',{name:'Reset filters',exact:true}).press('Enter')
      await view.locator('[data-register-row]').first().waitFor({timeout:45000})
      assert.equal(await search.inputValue(),'')
      assert.equal(await page.getByLabel('Date from',{exact:true}).inputValue(),'')
      states.push('keyboard reset')
      const route='**/api/shop/accounting/journal-entries**'
      let fails=0
      const fail=async r=>{
        fails++
        await new Promise(done=>setTimeout(done,700))
        await r.fulfill({status:503,json:{error:'Synthetic service interruption'}})
      }
      await page.route(route,fail)
      await search.fill(items.source)
      await view.locator('[aria-label="Journal entries"] > [aria-hidden]').first().waitFor({state:'attached'})
      states.push('loading')
      await alert.waitFor({timeout:30000})
      assert(fails>0)
      assert.equal(await empty.count(),0)
      assert.equal(await view.locator('[data-register-row]').count(),0)
      states.push('unavailable')
      await page.unroute(route,fail)
      await alert.getByText('Retry',{exact:true}).press('Enter')
      await sourceLink.waitFor({timeout:30000})
      assert.equal(await search.inputValue(),items.source)
      states.push('recovered')
      log({states,fails,actor:'accountant',rows:await view.locator('[data-register-row]').count()})
      step='signed statements'
      await page.getByText('Profit & loss and balance sheet',{exact:true}).first().click()
      const doc=page.locator('.financial-print')
      await doc.waitFor()
      await page.evaluate(()=>{window.requestCount=0;window.print=()=>window.requestCount++})
      for(const [kind10,title] of [['Profit & Loss','Statement of Comprehensive Income'],['Balance Sheet','Statement of Financial Position']]){
        await page.getByText(kind10,{exact:true}).first().click()
        const check=page.getByRole('checkbox',{name:'Hide zero-value accounts'})
        assert.equal(await check.isChecked(),false)
        for(const filtered of [false,true]){
          if(filtered)await check.press('Space')
          const txt=(await doc.innerText()).replace(/\s+/g,' ').toLowerCase()
          assert(txt.includes(title.toLowerCase())&&txt.includes('all recorded periods')&&txt.includes('generated by myshop'))
          assert(!/\b(?:nan|infinity|undefined)\b/.test(txt))
          assert(txt.includes(filtered?'zero-value detail hidden':'full statement'))
          if(kind10==='Balance Sheet')assert(txt.includes('total liabilities and equity'))
          const count=await page.evaluate(()=>window.requestCount)
          await page.getByText('Print PDF',{exact:true}).click()
          assert.equal(await page.evaluate(()=>window.requestCount),count+1)
          const tag=(kind10==='Balance Sheet'?'bs':'pl')+(filtered?'-filtered':'-all')
          await doc.screenshot({path:out(tag+'.png')})
          await page.pdf({path:out(tag+'.pdf'),printBackground:true,format:'A4'})
          log({tag,title,filtered,requests:count+1,actor:'accountant',scope:'all recorded periods'})
        }
      }
      log({equalTimestamp:5001,boundary:[refs[998],refs[1000]],rendered:size,export:refs.length})
      await page.screenshot({path:out('end.png')})
      return
    }
    if(kind==='closing'){
      for(const [tab,slug] of [['Closing','shift-closing-z-report'],['Interim','interim-shift-report-x-report']]){
      step='closing menu '+tab
      if(tab==='Interim')await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch)
      await nav()
      await search().fill(tab)
      await page.locator('a[href*="'+slug+'"]').first().click()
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
          assert(data[2].includes('cash-'))
          for(const j of [3,4,5])assert.equal(Number(data[j].replace(/[^0-9.]/g,'')),amount)
          assert.equal(Number(data[6].replace(/[^0-9.]/g,'')),0)
          assert(data[7].toLowerCase().includes('closed'))
          await row.scrollIntoViewIfNeeded()
          const y=await row.evaluate(r=>r.getBoundingClientRect().top)
          if(i)await row.press('Enter');else await action.click()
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
          log({tab,zoom,amount,data,y,back,selected:items.ids[i],action:i?'enter':'click',escape:true,print:1})
          assert(Math.abs(y-back)<2)

        }
      }
      }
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
