const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
module.exports=async function run({url,edition,report,ids,token,revoke,log,work}){
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
  const root=path.resolve(__dirname,'../../client');
  const mocks={
    AuthContext:"export const useAuth=()=>({user:{id:'owner',role:'admin'},tenant:{id:'test',name:'Synthetic shop'}})",
    useReportFilters:"export const useReportFilters=()=>({category:window.t.category,filters:{branchId:''},range:{from:'2026-12-19',to:window.t.category==='sales'?'2027-12-31':new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Karachi'}).format(new Date())},setCategory:()=>{}})",
    apiClient:`export const apiClient={post:async(path,body)=>{const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('Queue failed');return r.json()},getBlob:async path=>{const r=await fetch(path);if(!r.ok)throw Error('Forbidden');return r.blob()},get:async(path,headers,signal)=>{
      const r=await fetch(path,{signal});
      if(!r.ok)throw Error('Read failed');
      const j=await r.json();
      if(path.includes('closingId=')){
        window.reads.push(j.id);
        if(window.incomplete){delete j.snapshot.closing.actual;delete j.snapshot.closing.variance}
        if(window.delay===j.id)await new Promise(resolve=>window.finish=resolve);
      }
      return j;
    }}`,
    edition:"export const EDITION='"+edition+"',hasFeature=()=>true",
    printDocument:"export const printDocument=async()=>{throw Error('device disabled')}",
    catalogueModel:"export const itemKeyFor=()=>''"
  };
  const es=require(path.join(root,'node_modules/esbuild'));
  const data=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client';
    import {MemoryRouter,Routes,Route} from 'react-router-dom';
    import Page from './src/components/reports/ReportDetailPage';
    const t=window.t;
    createRoot(document.querySelector('main')).render(<MemoryRouter initialEntries={['/'+t.category+'/'+t.slug]}>
      <Routes><Route path="/:reportCategory/:reportSlug" element={<Page catalog={[t]} pins={{isPinned:()=>false,markOpened:()=>{},togglePin:()=>{}}} renderFilterBar={x=><div>{x}</div>}/>}/></Routes>
    </MemoryRouter>)`},plugins:[{name:'fixture',setup(b){
      b.onResolve({filter:/.*/},a=>{const n=a.path.split('/').at(-1);if(n in mocks)return {path:n,namespace:'mock'}});
      b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}))
    }}]});
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
  const shot=name=>log+'.'+edition+'.'+name+'.png';
  try{
    const p=await browser.newPage({viewport:{width:1060,height:800},acceptDownloads:true,extraHTTPHeaders:{authorization:'Bearer '+token}});
    p.setDefaultTimeout(6500);
    await p.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort());
    const mount=async(category,slug,title)=>{
      await p.goto(url+'/');
      await p.evaluate(t=>{window.t=t;window.reads=[];window.prints=[];window.print=()=>{window.printRows=document.querySelectorAll('tbody tr').length}}, {category,slug,title});
      const cssPath=path.join(root,'dist-standalone/assets');
      if(fs.existsSync(cssPath))for(const css of fs.readdirSync(cssPath).filter(f=>/^index-.*css$/.test(f)))await p.addStyleTag({path:path.join(cssPath,css)});
      await p.addScriptTag({content:data.outputFiles[0].text});
      await p.locator('tbody tr').first().waitFor();
    };
    const by=name=>p.getByRole('button',{name,exact:true});
    if(report==='mix'){
      await mount('sales','payment-method-summary','Payment Method Summary');
      const expected=[['Cash','2','460'],['Card','2','400'],['All receipts','2','860']];
      const rows=await p.locator('tbody tr').evaluateAll(rs=>rs.map(row=>Array.from(row.cells,c=>c.textContent)));
      for(const [name,n,v] of expected)assert.deepEqual(rows.find(x=>x[0]===name)?.slice(0,3),[name,n,v]);
      await p.screenshot({path:shot(report)});
      for(const [name,ext] of [['CSV (filtered)','csv'],['Excel','xlsx'],['PDF','pdf']]){
        const wait=p.waitForEvent('download');await by(name).click();
        const file=log+'.'+edition+'.mix.'+ext;
        await (await wait).saveAs(file);
        if(ext==='csv')for(const a of expected)assert(fs.readFileSync(file,'utf8').includes(a.join(',')));
        if(ext==='xlsx'){
          const xl=require(path.join(root,'node_modules/xlsx')),wb=xl.readFile(file);
          const sheet=xl.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1});
          for(const a of expected)assert.deepEqual(sheet.find(x=>x[0]===a[0]).slice(0,3).map(String),a);
        }
      }
      await by('Print').click();await p.waitForFunction(()=>window.printRows===3);
      const queued=p.waitForResponse(r=>r.url().endsWith('/reports/exports')&&r.status()===202);
      await by('Full CSV (all channels)').click();
      await queued;
      assert.equal(await work(),true);
      const file=log+'.'+edition+'.queue.csv';
      const wait=p.waitForEvent('download');
      await by('Download full CSV').click();
      await (await wait).saveAs(file);
      const published=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'').trim().replaceAll('\r','');
      assert.equal(published,fs.readFileSync(log+'.'+edition+'.mix.csv','utf8').replace(/^\uFEFF/,'').trim().replaceAll('\r',''));
      return;
    }
    const row=n=>p.locator('tbody tr').filter({hasText:String(n)});
    const close=()=>by('← Back to results').press('Enter');
    const documentTarget=async(n,id,repeat=1)=>{
      await p.waitForFunction(()=>!!document.querySelector('#closing-preview')?.contentDocument?.body?.innerText.includes('WP-17 IT'));
      const frame=p.locator('#closing-preview');
      assert.equal(await frame.getAttribute('data-shift'),id);
      const amount=Number(n).toLocaleString('en-US');
      assert((await p.frameLocator('#closing-preview').locator('body').innerText()).includes(amount));
      await frame.evaluate(el=>el.contentWindow.print=()=>window.prints.push([el.dataset.shift,el.contentDocument.body.innerText]));
      for(let i=0;i<repeat;i++){
        const count=await p.evaluate(()=>window.prints.length);
        await by('Reprint').click();
        await p.waitForFunction(v=>window.prints.length>v,count);
        const [target,body]=await p.evaluate(()=>window.prints.at(-1));
        assert.equal(target,id);assert(body.includes(amount));
        const requested=await p.evaluate(()=>window.reads.at(-1));
        assert.equal(requested,id);
        fs.appendFileSync(log+'.shift',JSON.stringify({edition,selected:id,requested,preview:id,amount:n,target,requests:await p.evaluate(()=>window.reads.slice())})+'\n');
      }
    };
    await mount('cash_shift','shift-closing-z-report','Shift Closing');
    await p.setViewportSize({width:790,height:640});
    await p.evaluate(()=>document.documentElement.style.fontSize='20px');
    await row(997).scrollIntoViewIfNeeded();
    await row(997).getByText('Saved report unavailable').waitFor();
    await row(997).locator('td').nth(1).click();
    assert.equal(await by('Reprint').count(),0);
    assert.equal(await p.locator('#closing-preview').count(),0);
    if(await by('← Back to results').count())await close();
    await p.evaluate(()=>document.documentElement.style.fontSize='');
    await p.setViewportSize({width:1060,height:800});
    await p.evaluate(()=>window.incomplete=true);
    await row(3080).press('Enter');
    await p.getByRole('alert').waitFor();
    assert.equal(await by('Reprint').count(),0);
    assert.equal(await p.locator('#closing-preview').count(),0);
    await close();
    await p.evaluate(()=>window.incomplete=false);
    await row(3080).press('Enter');
    await documentTarget(3080,ids[1],0);
    await p.evaluate(()=>window.incomplete=true);
    await by('Reprint').click();
    await p.getByRole('alert').waitFor();
    assert.equal(await p.locator('#closing-preview').count(),0);
    assert.equal(await p.evaluate(()=>window.prints.length),0);
    await close();
    await p.evaluate(()=>window.incomplete=false);
    await by('Opening cash').click();
    await row(1650).locator('td').nth(1).click();
    await documentTarget(1650,ids[0],2);
    await close();
    for(const [i,j] of [[0,1],[1,0]]){
      const amounts=[1650,3080];
      await p.evaluate(id=>{window.delay=id;window.finish=null},ids[i]);
      await row(amounts[i]).getByText('View closing report').click();
      await p.waitForFunction(()=>!!window.finish);
      await close();
      await row(amounts[j]).press('Enter');
      await documentTarget(amounts[j],ids[j]);
      await p.evaluate(()=>{window.delay=null;window.finish()});
      await p.waitForTimeout(80);
      await documentTarget(amounts[j],ids[j]);
      await p.screenshot({path:shot('Z-'+j)});
      await p.keyboard.press('Escape');
    }
    await mount('cash_shift','interim-shift-report-x-report','Interim Shift Report');
    await row(1199).getByText('Uncounted').first().waitFor();
    await p.getByRole('searchbox').fill('3080');
    await row(3080).press('Enter');
    await documentTarget(3080,ids[1]);
    await revoke();
    await by('Reprint').click();
    await p.getByRole('alert').waitFor();
    assert.equal(await p.locator('#closing-preview').count(),0);
    assert.equal(await p.evaluate(()=>window.prints.length),1);
  }finally{await browser.close()}
}
