// Only for isolated PostgreSQL fixtures. Use signed-in pages, no printer or device jobs.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const xlsx=require(path.resolve('../client/node_modules/xlsx'));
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
    if(kind.startsWith('calendar')){
      step='shop date';
      const tz=items.zone;
      await page.getByText('Purchases',{exact:true}).first().click({timeout:18000});
      await page.clock.setFixedTime(new Date('2026-12-20T19:30:00Z'));
      await page.locator('[aria-label="Purchases sections"]').getByText('Reports',{exact:true}).click();
      const filter=page.getByLabel('Filter supplier for ledger');
      await filter.selectOption(items.ids[0]);
      const row=btn('CAL-1');
      await row.waitFor();
      await page.getByText('~97.1% overdue',{exact:true}).waitFor();
      await row.press('Enter');
      await page.getByText('Due Dec 20, 2026',{exact:true}).waitFor();
      await page.screenshot({path:out('due.png')});
      await btn('Back to ledger').click();
      assert.equal(await filter.inputValue(),items.ids[0]);
      await btn('More actions').click();
      const ledger=await save('Export CSV','ledger.csv');
      await page.getByText('AP Aging',{exact:true}).first().click();
      await page.getByText('2026-12-20',{exact:true}).first().waitFor();
      const ap=await save('Export','ap.csv');
      assert.equal(ap.length,11);
      for(const line of ap.slice(1)){
        const ref=line[1].replace(/^#/,'');
        const l=ledger.find(r=>r[7]===ref);
        assert(l,ref);
        assert.equal(l[11],line[2]);
        assert.equal(l[5],Number(line[3])>0?'OVERDUE':'PENDING');
      }
      await page.screenshot({path:out('ap.png')});
      log({tz,ledger,ap});
      return;
    }
    if(kind==='supplier'){
      step='Purchases';
      await page.getByText('Purchases',{exact:true}).first().click({timeout:18000});
      await page.locator('[aria-label="Purchases sections"]').getByText('Reports',{exact:true}).click();
      const [vendor,bill,pay]=items.ids;
      const filter=page.getByLabel('Filter supplier for ledger');
      await filter.selectOption(vendor);
      step='ledger';
      const pb=btn('UAT-PB-01'),ref=btn('Ref-Dec21');
      await pb.waitFor();
      assert.equal(await page.getByText(/% overdue/).count(),0);
      const axis=page.locator('.recharts-yAxis .recharts-cartesian-axis-tick-value');
      // This seven-month chart can be empty if the fixed fixture has aged out.
      if(await page.locator('.recharts-wrapper').count()){
        await axis.first().waitFor();
        const ticks=await axis.allTextContents();
        assert(ticks.length>1);
        assert.equal(new Set(ticks).size,ticks.length);
        log({ticks,undatedOverdue:false});
      }
      await page.evaluate(()=>document.body.style.zoom='125%');
      await pb.scrollIntoViewIfNeeded();
      const offsets=()=>pb.evaluate(e=>{const a=[];for(;e;e=e.parentElement)if(e.scrollTop)a.push(e.scrollTop);return a});
      await pb.focus();
      const start=await offsets();
      await pb.press('Enter');
      const dialog=page.getByRole('dialog',{name:'Supplier document'});
      const check=async(...words)=>{
        const text=await dialog.innerText();
        for(const v of words)assert(text.includes(v),v);
        log({document:text});
      };
      await check(bill,'Due date not set','2,065','1,065','1,000');
      await page.screenshot({path:out('bill.png')});
      await dialog.getByText('Ref-Dec21',{exact:true}).click();
      await check(pay,'1,000','UAT-PB-01');
      await page.screenshot({path:out('allocation.png')});
      await btn('Back to previous document').click();
      await check(bill);
      await btn('Back to ledger').click();
      await dialog.waitFor({state:'hidden'});
      assert.equal(await filter.inputValue(),vendor);
      const end=await offsets();
      log({start,end,selection:vendor});
      assert.deepEqual(start,end);
      step='download';
      await btn('More actions').click();
      const rows=await save('Export CSV','bills.csv');
      log({rows});
      assert.equal(rows.length,3);
      assert.equal(String(rows[1][4]),'1065');
      assert.equal(rows[1][8],pay);assert.equal(rows[2][8],bill);
      assert(String(rows[1][10]).includes(bill));
      assert.equal(rows[2][11],'Due date not set');
      await btn('View All Suppliers').click();
      await page.getByText('Al-Noor Traders',{exact:true}).first().waitFor();
      await page.screenshot({path:out('suppliers.png')});
      return;
    }
    if(kind==='audit'){
      await nav();
      const home=page.url();
      await search().fill('Audit');
      const link=page.locator('a[href*="/dashboard/reports/view/audit"]').first();
      await link.waitFor();
      const panel=await link.evaluate(a=>a.href);
      const at=(url,d)=>url.split('?')[0]+'?preset=custom&from='+d+'&to='+d;
      const misses=[];
      for(const [day,n,signals] of [[15,0,0],[16,1,1],[17,1,1],[18,1,2],[19,2,2]]){
        const date='2026-12-'+day;
        const read=async(path,go)=>{
          const pending=page.waitForResponse(r=>r.url().includes(path)&&r.url().includes('from='+date)&&r.url().includes('to='+date));
          await go();
          const res=await pending;
          assert.equal(res.status(),200);
          return res.json();
        };
        const summary=await read('/reports/audit/summary',()=>page.goto(at(panel,date)));
        await page.getByText('Risk signals',{exact:true}).waitFor();
        const risk=page.getByText('Risk signals',{exact:true});
        await page.waitForTimeout(200);
        const alert=(await page.locator('body').innerText()).split('Risk signals').at(-1);
        for(const flag of summary.suspicious)assert(alert.includes(flag.detail));
        await page.screenshot({path:out(day+'-summary.png')});
        const drill=page.getByRole('link',{name:'View channel flags'});
        const hasLink=await drill.isVisible();
        const detail=await read('/reports/data/audit/suspicious-activity-detection',async()=>{
           if(hasLink)return drill.click();
           await page.goto(at(panel.replace('/view/audit','/audit/suspicious-activity-detection'),date));
        });
        assert.equal(detail.rows.length,n);
        if(n){
          await page.locator('table.table-modern tbody tr').first().waitFor();
          const csv=await save('CSV (filtered)',day+'.csv');
          const book=await save('Excel',day+'.xlsx');
          assert.equal(csv.length,1+n);assert.equal(book.length,1+n);
          await save('PDF',day+'.pdf');
          await page.evaluate(()=>window.proof=null);
          await btn('Print').click();
          await page.waitForFunction(n=>window.proof?.length===n,n);
        }
        await page.screenshot({path:out(day+'-detail.png')});
        const ok=hasLink&&summary.suspicious.length===signals&&!alert.includes('No unusual activity');
        log({date,flags:summary.suspicious,detail:detail.rows,hasLink,alert,ok});
        if(!ok)misses.push(day);
      }
      assert.deepEqual(misses,[]);
      const stub='**/reports/audit/summary**';
      await page.route(stub,route=>route.fulfill({status:503,json:{error:'synthetic'}}));
      await page.goto(at(panel,'2026-12-16'));
      await page.getByText('Audit checks unavailable.',{exact:false}).first().waitFor();
      assert.equal(await page.getByText(/Neither void-rate|No unusual/).count(),0);
      await page.unroute(stub);
      await btn('Retry').last().click();
      await page.getByText(/Channel check/).first().waitFor();
      log({failedRead:'503, no clear message',retry:'channel flag visible'});
      return;
    }
    if(kind==='restricted'){
      step='assigned-only role';
      await nav();await search().fill('Executive');
      const summary=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/shop/reports/executive-summary?'));
      await page.locator('a[href*="/dashboard/reports/view/executive"]').first().click();
      const denied=await summary;
      log({assignedOnly:denied.status()});assert.equal(denied.status(),403);
      const yearly=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/shop/reports/executive-summary?'));
      await btn('Year to date overview').click();
      assert.equal((await yearly).status(),403);
      assert.equal(await page.getByText(/Shop-wide accounting from/).count(),0);
      log({assignedYearly:403});
      assert(!/West review.*921/.test(await page.locator('body').innerText()));
      return;
    }
    if(kind==='executive'){
      step='Reports';await nav();
      await search().fill('Executive');
      await page.locator('a[href*="/dashboard/reports/view/executive"]').first().click();
      const select=page.locator('#report-store');
      const labels=await select.locator('option').allTextContents();
      log({labels});
      const summary=branch=>page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/shop/reports/executive-summary?')&&new URL(r.url()).searchParams.get('branchId')===branch);
      const check=async(label,expected,go,id)=>{
        step=id;
        const selected=await select.getByRole('option',{name:label,exact:true}).getAttribute('value');
        assert(selected);
        const [response]=await Promise.all([summary(selected),go()]);
        assert.equal(response.request().headers()['x-branch-id'],selected);
        const request=response.request();
        const query=new URL(request.url()).searchParams;
        log({id,status:response.status(),consistent:request.headers()['x-branch-id']===query.get('branchId'),from:query.get('from'),to:query.get('to')});
        assert.equal(response.status(),200);
        const data=await response.json();
        await btn('Excel').waitFor();
        const rows=await save('Excel',id+'.xlsx');
        await save('PDF',id+'.pdf');
        const value=k=>rows.find(r=>r[0]===k)?.[1];
        log({id,label:value('Branch'),sales:value('Net sales'),cost:value('Line cost'),orders:value('Orders'),profit:value('Profit estimate')});
        assert.equal(data.kpis.netSales,expected);
        assert.equal(value('Net sales'),expected);
        assert.equal(value('Branch'),label);
        await page.screenshot({path:out(id+'.png')});
      };
      await select.waitFor();
      await check('West review',921,()=>select.selectOption({label:'West review'}),'west');
      await btn('More filters').click();
      const name='West check '+mode;
      await page.getByPlaceholder('Name',{exact:true}).fill(name);
      await Promise.all([page.waitForResponse(r=>r.url().includes('/reports/filter-presets')&&r.request().method()==='POST'&&r.status()===201),btn('Save').click()]);
      await check('East review',736,()=>select.selectOption({label:'East review'}),'east');
      await btn('Saved filters…').click();
      await check('West review',921,()=>page.getByLabel('Saved filters',{exact:true}).selectOption({label:name}),'reloaded');
      await btn('Year to date overview').click();
      await page.getByText(/Shop-wide accounting from/).waitFor({timeout:15000});
      assert.equal(await select.count(),0);
      const ytd=await page.getByText(/Shop-wide accounting from/).innerText();
      assert.match(ytd,/from \d{4}-01-01 to \d{4}-\d{2}-\d{2} \(Asia\/Karachi\)/);
      log({ytd});
      await page.screenshot({path:out('ytd.png')});
      await btn('Executive summary').click();
      await btn('Excel').waitFor();
      assert.equal(await select.locator('option:checked').innerText(),'West review');
      await btn('Reset filters').click();
      await page.waitForFunction(()=>document.querySelector('#report-store')?.value==='');
      log({reset:true});
      return;
    }
    if(kind==='split'||kind==='open'){
      step='home payment';
      await page.getByText('Payment mix',{exact:true}).waitFor({timeout:16000});
      await page.getByText(kind==='split'?'53.49%':'100%',{exact:true}).first().waitFor();
      const body=await page.locator('body').innerText();
      assert(!body.includes('All receipts'));
      await page.screenshot({path:out('chart.png'),fullPage:true});
      const toggle=page.getByText('Payment mix',{exact:true}).locator('xpath=ancestor::*[.//button[normalize-space(.)="Table"]][1]').getByRole('button',{name:'Table'});
      await toggle.click();
      const table=page.locator('table').filter({hasText:'Paid by'}).first();
      const text=await table.innerText();
      log({retained:text,chart:kind==='open'?'100%':'53.49 / 46.51'});
      for(const n of kind==='open'?['430']:['460','400'])assert(text.includes(n));
      if(kind==='split'){
        assert(body.includes('46.51%'));
        step='stock table';
        const row=page.locator('table').filter({hasText:'Reorder at'}).locator('tbody tr').filter({hasText:'Tea'}).first();
        const cells=await row.locator('td').allInnerTexts();
        log({stock:cells});
        assert.deepEqual(cells.slice(1),['8','10','2','2','28 d']);
        step='recheck after stock edit';
        await change();
        await page.reload();
        await page.getByText('53.49%',{exact:true}).first().waitFor();
        await row.waitFor();
        const after=await row.locator('td').allInnerTexts();
        assert.deepEqual(after.slice(1),['8','12','4','2','28 d']);
        log({after});
        step='payment report';
        await nav();
        await search().fill('Payment Method');
        await page.locator('a[href*="/dashboard/reports/sales/payment-method-summary"]').first().click();
        const report=page.locator('table.table-modern').last();
        const heading=report.locator('thead button').nth(2);
        for(const direction of ['first','second']){
          await heading.click();
          await page.waitForTimeout(150);
          const csv=await save('CSV (filtered)',direction+'.csv');
          await save('Excel',direction+'.xlsx');
          const amounts=Object.fromEntries(csv.slice(1).map(r=>[r[0],Number(r[2])]));
          log({direction,csv});
          assert.deepEqual(amounts,{Cash:460,Card:400,'All receipts':860});
          await page.screenshot({path:out(direction+'.png')});
        }
        return;
      }
      step='milk stock';
      const milk=page.locator('table').filter({hasText:'Reorder at'}).locator('tbody tr').filter({hasText:/milk/i}).first();
      await milk.waitFor();
      const units=await milk.locator('td').allInnerTexts();
      log({milk:units});
      assert.deepEqual(units.slice(1,4),['3','10','7']);
      step='active X';await nav();await search().fill('Interim');
      await page.locator('a[href*="interim-shift-report-x-report"]').first().click();
      const x=page.locator('table.table-modern tbody tr').filter({hasText:'Live X'}).first();
      const line=await x.innerText();
      assert(line.includes('3080'));assert(line.includes('Uncounted'));
      await page.screenshot({path:out('active.png')});
      log({live:true,expected:3080});
      if(mode==='simple'){
        step='current and earlier session';
        await page.locator('a[href="/day"]').first().click();
        const picker=page.getByTestId('day-picker');
        await picker.getByText(/Day 1 .*closed/).first().click();
        assert(await btn('Close Business Day').isDisabled());
        assert(await btn('− Cash out (expense)').isDisabled());
        await page.screenshot({path:out('previous.png')});
        await btn('View open session').click();
        assert(await btn('Close Business Day').isEnabled());
        assert(await btn('− Cash out (expense)').isEnabled());
        await page.screenshot({path:out('current.png')});
        log({historicalWrites:'disabled',activeRestored:true});
      }
      return;
    }
        step='Reports';await nav();
    const root=page.url();
    const table=page.locator('table.table-modern').last();
    let failures=0;
    for(const [key,expected] of Object.entries(items)){
      const [category,slug]=key.split('/');
      const date=slug==='expiry-report'?'2030-12-31':'2026-12-19';
      try{
        step='find';
        if(!await search().isVisible())await page.goto(root);
        const link=page.locator('a[href*="/dashboard/reports/'+key+'"]').first();
        if(!await link.count())await search().fill(slug.split('-')[0]);
        step='open';
        await link.click({timeout:3000});
        const dataUrl='/reports/data/'+key+'?';
        step='date';
        await btn('Custom…').click();
        const response=page.waitForResponse(r=>{
          const u=new URL(r.url());
          return r.url().includes(dataUrl)&&u.searchParams.get('from')===date&&u.searchParams.get('to')===date;
        });
        await page.locator('#report-from').fill(date);
        await page.locator('#report-to').fill(date);
        await btn('Run').click();
        const res=await response;
        assert(res.ok());
        const data=await res.json();
        step='source';
        const contains=rows=>rows.some(r=>expected.every(v=>r.map(String).includes(String(v))));
        assert(contains(data.rows),JSON.stringify(data.rows.slice(0,1)).substring(0,100));
        await table.locator('tbody tr').first().waitFor();
        step='print';
        await page.evaluate(()=>window.proof=null);
        await btn('Print').click();
        await page.waitForFunction(()=>!!window.proof);
        const proof=await page.evaluate(()=>window.proof);
        assert(contains(proof));
        step='csv';
        const csv=await save('CSV (filtered)',slug+'.csv');
        assert(contains(csv.slice(1)));
        step='xlsx';
        const sheet=await save('Excel',slug+'.xlsx');
        assert(contains(sheet.slice(1)));
        step='pdf';await save('PDF',slug+'.pdf');
        await page.screenshot({path:out(slug+'.png')});
        log({key,date,expected,role:'owner',rows:data.rows,print:proof,pass:true});
      }catch(e){
        failures++;log({key,step,error:e.message.split('\n')[0].slice(0,110)});
        if(failures<3)await page.screenshot({path:out(slug+'-error.png')});
        if(failures>=3&&step!=='source')break;
      }
    }
    step='Builder';
    await page.goto(root);
    await search().fill('Report Builder');
    await page.locator('a[href*="/dashboard/reports/view/custom"]').first().click();
    const field=page.getByText('Field library',{exact:true}).locator('..').locator('button').first();
    const label=await field.innerText();
    await field.click();
    const name='R5 synthetic '+mode;
    await page.getByPlaceholder('e.g. Weekly branch margin').fill(name);
    const url='**/api/shop/reports/templates';
    await page.route(url,r=>r.request().method()==='POST'?r.fulfill({status:503,json:{error:'Offline test'}}):r.continue());
    await btn('Save column template').click();
    await page.getByText(/Save failed. Your columns/).waitFor();
    await page.unroute(url);
    await btn('Save column template').click();
    await page.getByText('Column template saved.').waitFor();
    await page.reload();
    page.once('dialog',d=>d.accept());
    await page.locator('select').filter({has:page.locator('option').filter({hasText:name})}).selectOption({label:name});
    await page.getByRole('button',{name:'Remove '+label,exact:true}).first().waitFor();
    await page.screenshot({path:out('layout.png')});
    log({builder:name,restored:label,failedSaveRetried:true});
    assert.equal(failures,0);
  }catch(e){
    log({step,failed:e.name,reason:e.message.split('\n')[0].slice(0,110)});
    if(page&&step!=='launch')await page.screenshot({path:out('failure.png')}).catch(()=>{});
    throw e;
  }finally{await browser?.close()}
}
