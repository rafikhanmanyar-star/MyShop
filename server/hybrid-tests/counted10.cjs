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
      const samples=[]
      let heldReads=0
      const begin=Date.now()
      page.on('response',r=>{
        const u=new URL(r.url())
        if(u.pathname===route&&r.status()===200)samples.push([Date.now()-begin,u.searchParams.get('scope')])
        if(u.pathname.includes('held-sales'))heldReads++
      })
      for(let j=0;j<2;j++){
        const next=await page.waitForResponse(r=>new URL(r.url()).pathname===route&&r.status()===200,{timeout:38000})
        await queue.getByText(/Check split receipt/).waitFor()
      }
      log({samples,heldReads})
      assert(samples.length>=2&&samples.at(-1)[0]>55000&&heldReads===0)
      const deniedPage=await browser.newPage({serviceWorkers:'block'})
      await deniedPage.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
      if(mode==='network')await deniedPage.setExtraHTTPHeaders({'x-myshop-device-id':device})
      await loginAs(deniedPage,'cash2')
      await deniedPage.goto(base+'/approvals'+key)
      await deniedPage.getByText('You have not asked for any corrections').waitFor()
      assert.equal(await deniedPage.getByText(/Check split receipt/).count(),0)
      await deniedPage.close()
      log({otherCashierNoAccess:true})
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
    if(kind==='accounting'){
      const tab=name=>page.getByRole('tab',{name,exact:true}).first()
      step='accounting'
      await page.getByText('Accounting',{exact:true}).first().click()
      await btn('See all').click()
      const expense=page.getByRole('table',{name:'Expenses',exact:true})
      await expense.getByText('R9 synthetic rent').waitFor()
      await expense.getByRole('button',{name:'Amount'}).click()
      const query=page.getByLabel('Search Expenses',{exact:true})
      await query.fill('absent')
      await expense.getByText('No matching records').waitFor()
      assert(await btn('Export CSV').isDisabled())
      await query.press('Escape')
      const expenses=await save('Export CSV','rent.csv')
      assert.equal(expenses.length,2)
      assert.equal(+expenses[1][4],35)
      assert.equal(expenses[1][0],items.today)
      assert.equal(expenses[1][3],'HBL')
      await page.screenshot({path:out('expenses.png')})
      log({step,expenses})
      const accounting=page.url()
      await page.getByText('Expenses page',{exact:true}).click()
      await page.waitForURL('**/expenses')
      await page.getByText('R9 synthetic rent',{exact:true}).first().waitFor()
      await page.goBack()
      await expense.getByText('R9 synthetic rent').waitFor()
      assert.equal(page.url(),accounting)
      log({step:'back',samePeriod:true})
      step='purchases'
      await tab('Purchases').click()
      const bills=page.getByRole('table',{name:'Supplier bills'})
      await bills.getByText('Al-Noor Traders').waitFor()
      const purchases=await save('Export CSV','purchases.csv')
      assert.equal(+purchases[1][3],2020)
      log({step,purchases})
      await btn('Open Purchases').click()
      await page.getByLabel('Search purchase bills').waitFor()
      await page.goBack()
      await bills.getByText('Al-Noor Traders').waitFor()
      step='receipts'
      await tab('Sales').click()
      await btn('Receipts and profit').click()
      await page.getByRole('table',{name:'Daily receipts'}).waitFor()
      const detail=await save('Export CSV','receipts.csv')
      const profit=await page.getByText(/Gross profit after returns and cost corrections/).first().textContent()
      log({step,detail,profit})
      assert.equal(+detail[1][5],430)
      assert.match(profit,/120\.00/)
      assert(detail.length>=2)
      await page.screenshot({path:out('receipts.png')})
      step='finance'
      await tab('Advanced (ledger)').click()
      await tab('Finance dashboard').click()
      await page.locator('tr[title="View ledger transactions"]').filter({hasText:/HBL|11102/}).first().click()
      const account=page.getByLabel('Filter by ledger account')
      await page.getByLabel('Ledger results').locator('a[href*="/accounting/source/expense/"]').first().waitFor()
      await account.locator('option[value="'+items.bank+'"]').waitFor({state:'attached'})
      assert.equal(await account.inputValue(),items.bank)
      const from=page.getByLabel('Date from',{exact:true}),to=page.getByLabel('Date to',{exact:true})
      await from.fill(items.today)
      await to.fill(items.today)
      await page.getByLabel('Ledger results').locator('a[href*="/accounting/source/expense/"]').first().waitFor()
      const link=page.getByLabel('Ledger results').locator('a[href*="/accounting/source/expense/"]').first()
      await link.click()
      await page.locator('article strong').filter({hasText:/Amount.*35/}).waitFor()
      await btn('Back to journal').click()
      await link.waitFor()
      assert.equal(await from.inputValue(),items.today)
      assert.equal(await to.inputValue(),items.today)
      await account.locator('option[value="'+items.bank+'"]').waitFor({state:'attached'})
      assert.equal(await account.inputValue(),items.bank)
      await page.screenshot({path:out('account.png')})
      log({step,account:true,from:items.today,to:items.today})
      return
    }
    if(kind==='count10'){
      const visit=async()=>{
        step='Open existing Adjustments tab'
        await page.getByText('Inventory',{exact:true}).first().click()
        await page.getByText('Adjustments',{exact:true}).first().click()
        await btn('Review stock count').click()
      }
      await visit()
      step='Set book location'
      const location=page.locator('select').filter({has:page.locator('option',{hasText:'Select location'})})
      await page.locator('option[value="'+items.site[0]+'"]').first().waitFor({state:'attached'})
      await location.selectOption(items.site[0])
      for(const [name,book] of [['Tea',10],['Milk',12]]){
        step='Enter '+name
        const row=page.locator('tr').filter({has:page.locator('input[type=checkbox]')}).filter({hasText:name}).last()
        await row.getByRole('spinbutton').first().fill(String(book-(name==='Milk'?1:0)))
        if(name==='Milk')await row.locator('input[aria-label$=" reason"]').fill('Synthetic variance')
      }
      step='Review both counts'
      await btn('Save draft and preview').click()
      await btn('Confirm reviewed count').waitFor()
      await page.screenshot({path:out('draft.png')})
      await page.reload()
      await visit()
      const list=page.locator('select').filter({has:page.locator('option',{hasText:'Review a draft'})})
      await list.selectOption({index:1})
      await btn('Confirm reviewed count').waitFor()
      step='Confirm after reopen'
      page.once('dialog',d=>d.accept())
      await btn('Confirm reviewed count').click()
      if(mode==='network'){
        await page.getByText(/different authorized approver/).first().waitFor()
        log({selfApproval:'denied'})
        const other=await browser.newPage({serviceWorkers:'block',viewport:{width:1400,height:900}})
        await other.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
        await other.setExtraHTTPHeaders({'x-myshop-device-id':device})
        page=other
        step='Sign in as second administrator'
        await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch)
        await page.fill('#login-username','counter2-'+tenant)
        await page.fill('#login-password',login)
        await page.press('#login-password','Enter')
        await visit()
        const pending=page.locator('select').filter({has:page.locator('option',{hasText:'Review a draft'})})
        await pending.selectOption({index:1})
        page.once('dialog',d=>d.accept())
        await btn('Confirm reviewed count').click()
      }
      await page.getByText('Review complete',{exact:true}).first().waitFor()
      await page.getByText(/adjusted/).first().waitFor()
      await page.screenshot({path:out('done.png')})
      log({mode,role:'owner',items:2,book:[10,12],physical:[10,11],reopened:true,reviewed:true})
      return
    }
    if(kind==='purchases'){
      await page.evaluate(()=>{
        window.printed=[]
        const append=Node.prototype.appendChild
        Node.prototype.appendChild=function(n){
          const v=append.call(this,n)
          if(n.tagName==='IFRAME'&&n.contentWindow)n.contentWindow.print=()=>window.printed.push(Array.from(n.contentDocument.querySelectorAll('tbody tr'),row=>Array.from(row.cells,c=>c.textContent)))
          return v
        }
      })
      const print=async label=>{const count=await page.evaluate(()=>window.printed.length);await btn(label).click();const rows=await page.evaluate(()=>window.printed);assert.equal(rows.length,count+1);return rows.at(-1)}
      const tab=name=>page.getByRole('tab',{name,exact:true}).filter({visible:true}).first()
      step='purchases'
      await page.getByText('Purchases',{exact:true}).first().click()
      const q=page.getByLabel('Search purchase bills')
      await q.fill('Al-Noor')
      const bills=page.getByLabel('Purchase bill results')
      await bills.getByText('Al-Noor Traders').first().waitFor()
      await page.getByLabel('Sort bills').selectOption('value')
      const printed=await print('Print bills')
      assert.equal(printed.length,1)
      assert.equal(+printed[0][3],2020)
      assert.deepEqual((await save('Export bills','bills.csv')).slice(1),printed)
      log({step,printed})
      await q.fill('unknown bill')
      assert(await btn('Export bills').isDisabled())
      await q.press('Escape')
      await btn('Reset filters').click()
      assert.equal(await q.inputValue(),'')
      await page.screenshot({path:out('bills.png')})
      step='received'
      await tab('Stock received').click()
      await page.getByText(/Al-Noor Traders/).first().waitFor()
      await page.screenshot({path:out('received.png')})
      step='supplier'
      await tab('Reports').click()
      const ledger=page.getByLabel('Supplier ledger entries')
      await ledger.getByText(/Al-Noor Traders/).first().waitFor()
      await page.getByLabel('Search supplier ledger').fill('Al-Noor')
      await ledger.getByRole('button',{name:'Date',exact:true}).click()
      const supplier=await print('Print ledger')
      assert.equal(+supplier[0][2],2020)
      await btn('More actions').click()
      const exportRows=await save('Export CSV','supplier.csv')
      assert(exportRows.some(r=>r.includes('Al-Noor Traders')&&r.some(x=>+x===2020)))
      log({step,supplier,exportRows})
      await page.screenshot({path:out('ledger.png')})
      step='valuation'
      await btn('Inventory Valuation').click()
      const stock=page.getByLabel('Valuation results')
      await stock.getByText('Tea',{exact:true}).waitFor()
      await stock.getByRole('button',{name:'Product name'}).click()
      const filter=page.getByPlaceholder('Filter by SKU or name…')
      await filter.fill('Tea')
      const one=await save('Export','tea.csv')
      assert.equal(one.length,2)
      assert.equal(one[1][0],'Tea')
      assert.deepEqual(one.slice(1),await print('Print valuation'))
      await filter.press('Escape')
      await stock.getByText('Milk',{exact:true}).waitFor()
      const both=await save('Export','valuation.csv')
      assert.deepEqual(both.slice(1),await print('Print valuation'))
      assert.deepEqual(both.slice(1).map(r=>[r[0],+r[2],+r[3],+r[4]]),[['Milk',12,60,720],['Tea',10,130,1300]])
      log({step,one,both})
      await page.screenshot({path:out('valuation.png')})
      return
    }
    if(kind==='follow'){
      step='menu'
      await page.getByText('Accounting',{exact:true}).first().click()
      await page.getByText('Advanced (ledger)',{exact:true}).first().click()
      await page.getByText('Journal entries',{exact:true}).first().click()
      const search=page.getByLabel('Search ledger',{exact:true})
      const sort=page.getByLabel('Sort ledger entries',{exact:true})
      const view=page.getByLabel('Ledger results',{exact:true})
      await search.waitFor()
      step='source'
      await sort.selectOption('reference-asc')
      await view.locator('[data-register-row]').nth(15).waitFor()
      await view.focus()
      await view.press('End')
      const link=view.locator('a[href$="'+items.ref+'"]').first()
      await link.waitFor()
      await link.scrollIntoViewIfNeeded()
      const initial=await view.evaluate(el=>el.scrollTop)
      log({step,initial,sort:await sort.inputValue(),rows:await view.locator('[data-register-row]').count()})
      assert(initial>0)
      await link.click()
      await page.waitForURL('**/accounting/source/**')
      await page.locator('article strong').filter({hasText:/Amount.*430/}).waitFor()
      await page.screenshot({path:out('source.png')})
      await btn('Back to journal').click()
      await view.locator('[data-register-row]').first().waitFor()
      log({step,back:await view.evaluate(el=>el.scrollTop),sort:await sort.inputValue(),rows:await view.locator('[data-register-row]').count()})
      await link.waitFor()
      await view.locator('[data-register-row].ring-brand').waitFor()
      log({matchedLinks:await view.locator('a[href$="'+items.ref+'"]').count(),active:await page.evaluate(()=>document.activeElement?.tagName)})
      const focus=await link.evaluate(a=>a===document.activeElement)
      const top=await view.evaluate(el=>el.scrollTop)
      const rows=await view.locator('[data-register-row]').count()
      const marked=await link.evaluate(a=>a.closest('[data-register-row]').classList.contains('ring-brand'))
      log({initial,top,focus,rows,marked,sort:await sort.inputValue()})
      assert(marked&&focus&&Math.abs(initial-top)<=1&&rows<=600)
      assert.equal(await sort.inputValue(),'reference-asc')
      await page.screenshot({path:out('back.png')})
      return
    }
    if(kind==='abandon'){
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
    step='refuse after upload'
    await page.route(/\/api\/shop\/expenses\/?(?:\?.*)?$/,r=>r.request().method()==='POST'?r.fulfill({status:403,json:{error:'Synthetic posting refusal'}}):r.continue())
    await form.locator('button[type=submit]').click()
    await form.getByRole('alert').waitFor()
    await change()
    await page.getByRole('button',{name:'Cancel',exact:true}).last().click()
    await page.reload()
    await page.getByRole('button',{name:/Add expense/i}).first().waitFor()
    assert.equal(await page.getByText('BATCH9-LAB',{exact:true}).count(),0)
    log({uploads,creates,afterRefusal:'no expense'})
    assert.equal(uploads,1)
    assert.equal(creates,1)
    return
    }
    if(kind==='funds'){
      const funding=mode==='simple'?['bank','cash','safe']:['bank','cash']
      const pick=async(selector,re)=>{
        const choice=selector.locator('option').filter({hasText:re}).first()
        await choice.waitFor({state:'attached'})
        const id=await choice.getAttribute('value')
        assert(id)
        await selector.selectOption(id)
      }
      for(const source of funding){
        step='expense-'+source
        await page.getByText('Expenses',{exact:true}).first().click()
        await page.getByRole('button',{name:/Add expense/i}).first().click()
        const form=page.locator('form').filter({has:page.locator('#expense-pay-from')})
        await form.locator('input[type=number]').fill('11')
        await pick(form.locator('select').first(),/rent|utilities|salaries|office supplies/i)
        await pick(form.locator('#expense-pay-from'),source==='bank'?/HBL/i:/Cash drawer/i)
        await form.getByPlaceholder('bill / receipt no.').fill(step)
        await form.getByPlaceholder(/K-Electric/).fill('Synthetic fund check')
        await form.getByPlaceholder(/Generator fuel/).fill('Supply')
        if(source==='safe'){
          await form.getByText(/From the safe/).click()
          await form.getByLabel('Why from the safe?').fill('Synthetic safe use')
        }
        await page.screenshot({path:out(step+'.png')})
        await form.locator('button[type=submit]').click()
        await page.getByText(step,{exact:true}).first().waitFor()
        await change(step)
        log({step})
        step='supplier-'+source
        await page.getByText('Purchases',{exact:true}).first().click()
        await btn('Pay').click()
        await page.fill('#quick-pay-amount','15')
        await pick(page.locator('#quick-pay-account'),source==='bank'?/11102|Main Bank Account/i:/11101|Cash on Hand/i)
        if(source==='safe'){
          await page.locator('select').filter({has:page.locator('option[value=safe]')}).selectOption('safe')
          await page.getByLabel('Why the safe (note)').fill('Synthetic supplier safe')
        }else if(source==='cash'){
          await page.locator('select').filter({has:page.locator('option[value=safe]')}).selectOption(items.active)
        }
        await page.fill('#quick-pay-notes',step)
        await page.screenshot({path:out(step+'.png')})
        await btn('Record payment').click()
        await page.getByText('Payment recorded',{exact:true}).first().waitFor()
        await change(step)
        log({step})
        await page.reload()
      }
      await page.getByRole('tab',{name:'Payments',exact:true}).first().click()
      await page.getByText('Al-Noor Traders',{exact:true}).first().waitFor()
      await page.screenshot({path:out('payments.png')})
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
    if(kind==='closing'){
      step='closing menu'
      await nav()
      await search().fill('Closing')
      await page.locator('a[href*="shift-closing-z-report"]').first().click()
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
          if(i)await row.press('Enter');else await action.click()
          await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(e=>e.innerText==='Reprint'&&!e.disabled))
          const frame=page.locator('#closing-preview')
          assert.equal(await frame.getAttribute('data-shift'),items.ids[i])
          await frame.evaluate(f=>{window.target=[];f.contentWindow.print=()=>window.target.push(f.dataset.shift)})
          await btn('Reprint').click()
          await page.waitForFunction(()=>window.target.length)
          assert.deepEqual(await page.evaluate(()=>window.target),[items.ids[i]])
          await page.screenshot({path:out(zoom.slice(0,3)+'-'+amount+'.png')})
          await page.keyboard.press('Escape')
          await frame.waitFor({state:'detached'})
          log({zoom,amount,action:i?'enter':'click',escape:true,print:1})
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
