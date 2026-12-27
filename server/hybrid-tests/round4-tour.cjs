// This module is loaded solely by the disposable continuous fixture.
const {chromium}=require('playwright');
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const xlsx=require(path.resolve('../client/node_modules/xlsx'));
module.exports=async({mode,base,branch,tenant,login,device,dir,catalog})=>{
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base));
  assert(process.env.PROOF_DATA_DIR?.includes('myshop-hybrid-synth-'));
  fs.mkdirSync(dir,{recursive:true});
  const out=name=>path.join(dir,mode+'-'+name);
  const log=o=>fs.appendFileSync(out('checks.jsonl'),JSON.stringify(o)+'\n');
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{
    const page=await browser.newPage({viewport:{width:1920,height:1080},serviceWorkers:'block',acceptDownloads:true});
    page.setDefaultTimeout(6500);
    if(mode==='network'){
      assert(device);
      await page.setExtraHTTPHeaders({'x-myshop-device-id':device});
    }
    await page.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    await page.addInitScript(()=>{window.print=()=>{
      window.printedCells=Array.from(document.querySelectorAll('table.table-modern tbody tr'),r=>Array.from(r.cells,c=>c.firstChild?.textContent??''));
      window.printedRows=window.printedCells.length;
    }});
    await page.goto(base+'/?org_id='+tenant+'&branch_id='+branch);
    await page.fill('#login-username','owner-'+tenant);
    await page.fill('#login-password',login);
    await page.press('#login-password','Enter');
    const nav=()=>page.getByText('Reports',{exact:true}).first().click({timeout:12000});
    const search=()=>page.getByPlaceholder(/^Search \d+ reports/);
    const by=name=>page.getByRole('button',{name,exact:true}).first();
    const logStep=step=>log({step});
    logStep('login');
    await nav();
    await search().waitFor();
    logStep('catalogue');
    const root=page.url();
    let failures=0;
    let closed;
    const priority=['payment-method-summary','shift-closing-z-report','interim-shift-report-x-report','delivery-activity','rider-activity','cash-drawer-summary','inventory-turnover'];
    const order=s=>priority.includes(s)?priority.indexOf(s):100;
    const sorted=[...catalog].sort((a,b)=>order(a.slug)-order(b.slug));
    const table=page.locator('table.table-modern').last();
    for(const {category,slug,title} of sorted){
      const info={category,slug};let stage='search';
      try{
        if(!await search().isVisible())await page.goto(root);
        await search().fill(title);
        const link=page.locator('a[href*="/dashboard/reports/'+category+'/'+slug+'"]').first();
        stage='open';
        await link.waitFor({timeout:2500});
        const [response]=await Promise.all([page.waitForResponse(r=>r.url().includes('/reports/data/'+category+'/'+slug+'?')),link.click()]);
        info.status=response.status();
        const data=await response.json();
        if(!response.ok())throw Error('HTTP');
        info.rows=data.rows.length;
        assert.equal(data.meta.shop,'WP-17 IT');
        if(slug==='inventory-turnover')info.turn=data.rows;
        if(['sales-by-customer','sales-by-cashier','top-customers','customer-purchase-history','cashier-performance'].includes(slug))
          info.sourceRows=data.rows;
        stage='table';
        await table.locator('th').first().waitFor();
        const cols=await table.locator('th').allTextContents();
        assert.equal(cols.length,data.columns.length);
        if(!data.rows.length){
          assert(await by('Print').isDisabled());
          info.noOutput=true;
        }else{
          const rendered=await table.locator('tbody tr').evaluateAll(rs=>rs.map(r=>Array.from(r.cells,c=>c.firstChild?.textContent??'')));
          const canonical=arr=>arr.map(row=>row.map(v=>v==null?'—':String(v)).join('|')).sort();
          if(data.rows.length<=40)assert.deepEqual(canonical(rendered),canonical(data.rows));
          stage='search and sort';
          const filter=page.getByPlaceholder('Search report',{exact:true});
          await filter.fill('noSuchMatch7777');
          await table.locator('tbody tr').first().waitFor({state:'hidden'});
          assert(await by('Print').isDisabled());
          await filter.fill('');
          await table.locator('tbody tr').first().waitFor();
          await table.locator('th button').first().click();
          await page.evaluate(()=>{window.printedRows=null});
          stage='print';
          await by('Print').click();
          await page.waitForFunction(n=>window.printedRows===n,data.rows.length);
          info.print=data.rows.length;
          const printed=await page.evaluate(()=>window.printedCells);
          assert.deepEqual(canonical(printed),canonical(data.rows));
          info.printCells=printed.reduce((n,row)=>n+row.length,0);
          const ordered=rows=>rows.map(row=>data.columns.map((_,i)=>row[i]==null||row[i]==='—'?'':String(row[i])));
          if(slug==='delivery-activity'){
            assert.deepEqual(ordered(printed),ordered([...data.rows].reverse()));
            assert.deepEqual(printed.filter(r=>r[3]==='Handover').map(r=>Number(r[7])),[200,410,500,540,600,400]);
            info.ascending=printed.map(r=>[r[0],r[1],r[3],r[7]]);
          }
          for(const [label,ext] of [['CSV (filtered)','csv'],['Excel','xlsx'],['PDF','pdf']]){
            stage=ext;
            const [item]=await Promise.all([page.waitForEvent('download'),by(label).click()]);
            const src=await item.path();
            const buffer=fs.readFileSync(src);
            if(ext==='pdf')assert.equal(buffer.toString('ascii',0,4),'%PDF');
            if(ext==='xlsx'){
              const wb=xlsx.read(buffer,{type:'buffer'});
              const sheet=xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1});
              assert.equal(sheet.length,1+data.rows.length);
              if(slug==='delivery-activity'){
                assert.deepEqual(ordered(sheet.slice(1)),ordered(printed));
                info.xlsxOrdered=true;
              }
              assert(wb.Sheets.Scope.A2.v.startsWith('WP-17 IT'));
            }
            if(ext==='csv'){
              assert(buffer.toString('utf8').includes(data.columns[0]));
              if(slug==='delivery-activity'){
                const wb=xlsx.read(buffer,{type:'buffer',raw:true,codepage:65001});
                const sheet=xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,defval:''});
                assert.deepEqual(ordered(sheet.slice(1)),ordered(printed));
                info.csvOrdered=true;
              }
            }
            info[ext]=buffer.length;
            if(priority.includes(slug))await item.saveAs(out(slug+'.'+ext));
          }
          if(priority.includes(slug))await page.screenshot({path:out(slug+'.png')});
          if(slug==='delivery-activity'){
            await table.locator('th button').first().click();
            const descending=await table.locator('tbody tr').evaluateAll(rs=>rs.map(r=>Array.from(r.cells,c=>c.firstChild?.textContent??'')));
            assert.deepEqual(ordered(descending),ordered(data.rows));
            info.descending=true;
          }
          if(slug==='payment-method-summary'){
            stage='retained';
            const all=data.rows.find(row=>row[0]==='All receipts');
            info.tenders=data.rows;
            assert.deepEqual(all.slice(1,6),[4,430,0,2690,0]);
          }
          if(slug==='cash-drawer-summary'){
            stage='shop times';
            assert.deepEqual(data.rows.map(row=>row.slice(4,6)).sort(),closed);
          }
          if(slug==='shift-closing-z-report'){
            closed=data.rows.map(row=>row.slice(0,2)).sort();
            stage='Z';
            for(const n of [1650,3080]){
              const row=table.locator('tbody tr').filter({hasText:String(n)}).filter({has:page.locator('td:nth-child(6)',{hasText:String(n)})}).first();
              await row.press('Enter');
              const frame=page.locator('#closing-preview');
              await frame.waitFor();
              await page.waitForFunction(()=>!!document.querySelector('#closing-preview')?.contentDocument?.body?.innerText);
              assert((await page.frameLocator('#closing-preview').locator('body').innerText()).includes('WP-17 IT'));
              const shift=await frame.getAttribute('data-shift');
              assert.equal(shift,data.closingIds[data.rows.findIndex(r=>Number(r[5])===n)]);
              await frame.evaluate(el=>{window.lastPrint=null;el.contentWindow.print=()=>window.lastPrint=el.dataset.shift});
              await by('Reprint').click();
              await page.waitForFunction(id=>window.lastPrint===id,shift);
              info['print'+n]=shift;
              await page.screenshot({path:out('saved-'+n+'.png')});
              await page.keyboard.press('Escape');
            }
          }
        }
        info.outcome='pass';
      }catch(e){
        info.outcome='failed';info.stage=stage;info.kind=e.name;failures++;
        if(failures<=3)await page.screenshot({path:out('review-'+slug+'.png')});
      }
      log(info);
      if(failures>=10)break;
      if(!await search().isVisible())await page.goBack();
    }
    for(const panel of ['executive','audit','custom']){
      if(!await search().isVisible())await page.goto(root);
      await search().fill(({executive:'Executive',audit:'Audit',custom:'Report Builder'})[panel]);
      const target=page.locator('a[href*="/dashboard/reports/view/'+panel+'"]').first();
      await target.waitFor({timeout:1200}).catch(()=>{});
      if(!await target.count()){log({panel,outcome:'no card'});failures++;continue}
      await target.click();
      await page.waitForTimeout(750);
      await page.screenshot({path:out('panel-'+panel+'.png')});
      log({panel,outcome:'opened only',path:new URL(page.url()).pathname});
      await page.goBack();
    }
    // Navigate through the real shell. Record only synthetic counts and expected
    // labels. Never save settings, close a day, approve, print or send a device job.
    let held=0;
    page.on('request',r=>{if(new URL(r.url()).pathname.includes('/shop/held-sales'))held++});
    const views=[
      ['/',/today|dashboard/i,[]],
      ['/sales-returns',/sales|returns/i,[]],
      ['/inventory',/Garden milk|Breakfast tea/i,[]],
      ['/procurement',/Unpaid|Supplier|bills/i,['Suppliers','Payments','Stock received','Reports']],
      ['/expenses',/Expenses/i,['Categories & budgets','Recurring','Approvals','Reports']],
      [mode==='simple'?'/day':'/shifts',/day|shift/i,[]],
      ['/accounting',/3,080/,[]],
      ['/approvals',/Under review/i,[]],
      ['/settings',/backup/i,[]]
    ];
    const markers=['3,120','3,080','2,065','1,800','1,320','1,650','745','1,630','1,040','430','Garden milk','Breakfast tea','Cash','Pending','Backup'];
    const examine=async(pathName,tab)=>{
      await page.waitForTimeout(430);
      const main=page.locator('main').first();
      const text=await (await main.count()?main:page.locator('body')).innerText();
      const seen=markers.filter(m=>text.includes(m));
      const error=/failed to load|something went wrong|could not load|unable to load/i.test(text);
      log({view:pathName,tab,seen,error,rows:await page.locator('tbody tr').count(),outcome:'sample'});
      if(['/','/day','/shifts','/approvals','/inventory','/procurement','/expenses','/sales-returns','/accounting'].includes(pathName))
        await page.screenshot({path:out('screen-'+(pathName.slice(1)||'home')+'-'+tab.replace(/[^a-zA-Z]/g,'')+'.png')});
      return text;
    };
    for(const [pathName,match,tabs] of views){
      try{
        const target=page.locator('a').filter({visible:true});
        const links=await target.evaluateAll(ls=>ls.map(a=>new URL(a.href).pathname));
        const i=links.indexOf(pathName);
        if(i<0){log({view:pathName,outcome:'navigation link absent'});continue}
        await target.nth(i).click();
        await page.waitForURL(u=>u.pathname===pathName||u.pathname.startsWith(pathName+'/'));
        if(pathName==='/approvals'){
          const shortage=page.getByText(/Short PKR 40\.00.*Under review/i);
          await shortage.waitFor();
          const route='**/api/shop/hybrid-orders';
          await page.route(route,r=>r.abort('internetdisconnected'));
          const retry=()=>page.evaluate(()=>window.dispatchEvent(new Event('app:reconnected')));
          await retry();
          await page.getByText('COD differences unavailable',{exact:true}).waitFor();
          assert.equal(await shortage.count(),0);
          assert.equal(await page.getByText(/nothing is waiting/i).count(),0);
          await page.screenshot({path:out('offline-approvals.png')});
          await page.unroute(route);
          await retry();
          await shortage.waitFor();
          await page.waitForTimeout(61000);
          assert.equal(held,0);
          await shortage.waitFor();
          log({heldRequests:held,disabledObservationMs:61000});
          log({step:'Read-only COD 40, lost connection, explicit unavailability and recovery',outcome:'verified'});
        }
        const content=await examine(pathName,'initial');
        if(!match.test(content))log({view:pathName,outcome:'check content'});
        for(const title of tabs){
          const tab=page.getByRole('tab',{name:title,exact:true}).first();
          if(!await tab.count()){log({view:pathName,tab:title,outcome:'tab locator absent'});continue}
          await tab.click();
          await examine(pathName,title);
          if(pathName==='/procurement' && title==='Reports'){
            const csv=async label=>{
              const [file]=await Promise.all([page.waitForEvent('download'),by('Export').click()]);
              await file.saveAs(out('purchase-'+label+'.csv'));
              const wb=xlsx.readFile(out('purchase-'+label+'.csv'),{raw:true,codepage:65001});
              return xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,defval:''}).slice(1);
            };
            await by('AP Aging').click();
            await page.getByText('Due date not set',{exact:true}).first().waitFor();
            const ap=await csv('aging');
            log({purchaseAging:ap});
            assert.equal(ap.length,1);
            assert.deepEqual(ap[0].slice(2),['Due date not set','','2065','Undated']);
            await page.screenshot({path:out('purchase-aging.png')});
            await by('Inventory Valuation').click();
            await page.getByText('SKUs in stock',{exact:true}).waitFor();
            const stock=await csv('valuation');
            log({purchaseStock:stock});
            assert.equal(stock.length,3);
            assert.equal(stock.reduce((n,x)=>n+Number(x[2]),0),8);
            assert.equal(stock.reduce((n,x)=>n+Number(x[4]),0),745);
            for(const [item,n,cost] of [['Garden milk',3,60],['Breakfast tea',4,130],['Last pack',1,45]]){
              const row=stock.find(x=>x[0]===item);
              assert.deepEqual(row.slice(2),[String(n),String(cost),String(n*cost),'LOW STOCK']);
            }
            await page.screenshot({path:out('purchase-valuation.png')});
          }
        }
      }catch(e){log({view:pathName,outcome:'incomplete',kind:e.name});if(pathName==='/approvals'||pathName==='/procurement')failures++}
    }
    assert.equal(failures,0);assert.equal(sorted.length,69);
  }finally{await browser.close()}
};
