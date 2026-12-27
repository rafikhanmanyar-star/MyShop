// Synthetic report UI against a CSV produced by the disposable PostgreSQL worker. No hardware.
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const root=path.resolve('client'),es=require(path.join(root,'node_modules/esbuild'));
const XLSX=require(path.join(root,'node_modules/xlsx'));
const {chromium}=require('playwright');
const dir=process.env.B02_QA;
async function run(){
 const mocks={
  AuthContext:"export const useAuth=()=>({user:{id:'tester',role:'admin'},tenant:{id:'shop',name:'Synthetic shop'}})",
  useReportFilters:"export const useReportFilters=()=>({category:window.test.category,filters:{branchId:''},range:{from:'2026-12-19',to:'2026-12-20'},setCategory:()=>{}})",
  reportsApi:"export const reportsApi={savedClosing:async id=>({id,snapshot:window.test.close,openedAt:window.test.data.rows[0][0],closedAt:window.test.data.rows[0][1],businessDate:'2026-12-19',openingCash:0}),reportData:async()=>{if(window.test.fail){window.test.fail=false;throw Error('Read failed. Synthetic reference')}return window.test.data}}",
  shopApi:"export const dayApi={z:async()=>window.test.close}",
  shiftZSlip:"export const shiftZSlipHtml=async()=>''",
  printDocument:"export const printDocument=async()=>{throw Error('Hardware disabled')}",
  edition:"export const EDITION='simple',hasFeature=()=>true",
  catalogueModel:"export const itemKeyFor=()=>''"
 };
 const bundle=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
 import React from 'react';
 import {createRoot} from 'react-dom/client';
 import {MemoryRouter,Routes,Route} from 'react-router-dom';
 import Page from './src/components/reports/ReportDetailPage';
 import CopyInvoice from './src/components/ui/CopyInvoice';
 const t=window.test;
 createRoot(document.body).render(<MemoryRouter initialEntries={['/'+t.category+'/'+t.slug]}>
 <Routes><Route path="/:reportCategory/:reportSlug" element={<Page catalog={[{category:t.category,slug:t.slug,title:t.title}]} pins={{isPinned:()=>false,markOpened:()=>{},togglePin:()=>{}}} renderFilterBar={x=><div>{x}</div>}/>}/></Routes>
 <div onClick={()=>window.leaked=true}><CopyInvoice value="SALE-1797685021469"/></div></MemoryRouter>);
 `},plugins:[{name:'adapters',setup(b){
  b.onResolve({filter:/.*/},a=>{const name=a.path.split('/').at(-1);if(name in mocks)return {path:name,namespace:'mock'}});
  b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}))
 }}]});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
 try{
  const p=await browser.newPage({viewport:{width:1280,height:860},timezoneId:'America/New_York',acceptDownloads:true});
  p.setDefaultTimeout(12000);
  p.on('pageerror',e=>console.error(e.message));
  await p.route('**/*',route=>route.abort());
  const mount=async test=>{
    await p.goto('about:blank');
    await p.evaluate(test=>{window.test=test;window.print=()=>window.printRows=document.querySelectorAll('tbody tr').length},test);
    if(process.env.R3_CSS)await p.addStyleTag({path:process.env.R3_CSS});
    await p.addScriptTag({content:bundle.outputFiles[0].text});
  };
  const by=name=>p.getByRole('button',{name,exact:true});
  for(const [category,slug] of [['financial','accounts-payable-aging'],['suppliers','outstanding-payables']]){
    const input=fs.readFileSync(process.env.R3_ROWS+'.simple.'+slug+'.csv','utf8').trim().split('\n');
    const columns=input.shift().split(',');
    const rows=input.map(line=>line.split(',').map((v,i)=>i===2?+v:v));
    assert.equal(rows.length,5001);
    await mount({category,slug,title:slug.replaceAll('-',' '),data:{columns,rows,total:rows.length},fail:true});
    await by('Retry').waitFor();
    for(const b of ['Excel','PDF','Print','Full CSV (all channels)'])assert(await by(b).isDisabled());
    await p.screenshot({path:path.join(dir,slug+'-failure.png')});
    await by('Retry').click();
    await p.locator('tbody tr').first().waitFor();
    const search=p.getByRole('searchbox');
    await search.fill(rows.findLast(r=>r[1].length===7)[1]);
    assert.equal(await p.locator('tbody tr').count(),1);
    await p.locator('tbody tr').first().focus();
    console.log('focus',await p.evaluate(()=>document.activeElement?.outerHTML.slice(0,90)));
    await p.keyboard.press('Enter');
    console.log('detail',await p.locator('dialog').count(),await p.evaluate(()=>document.activeElement?.tagName));
    await p.locator('dialog button').first().click();
    await search.fill('');
    await p.screenshot({path:path.join(dir,slug+'.png')});
    for(const [name,ext] of [['CSV (filtered)','csv'],['Excel','xlsx'],['PDF','pdf']]){
      const d=p.waitForEvent('download',{timeout:90000});
      await by(name).click({timeout:90000});
      const file=path.join(dir,slug+'.'+ext);
      await (await d).saveAs(file);
      if(ext==='csv')assert.deepEqual(fs.readFileSync(file,'utf8').trim().split('\n').slice(1),input);
      if(ext==='xlsx'){
        const wb=XLSX.readFile(file);
        const data=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1});
        assert.deepEqual(data.slice(1).map(r=>r[1]),rows.map(r=>r[1]));
        assert.equal(data.slice(1).reduce((v,r)=>v+r[2],0),5001);
      }
    }
    await by('Print').click();
    await p.waitForFunction(()=>window.printRows===5001);
    console.log('PASS',slug,'error, retry, final page search, keyboard details, CSV and Excel 5001, PDF created, simulated print DOM 5001');
  }
  await mount({category:'cash_shift',slug:'shift-closing-z-report',title:'Shift closing',data:{columns:['Opened','Closed','Cashier','Opening','Expected','Counted','Variance','Status'],
     rows:[['2026-12-19 07:48:50','2026-12-19 11:01:39','Test',0,1650,1650,0,'closed']],total:1,closingIds:['frozen']},
     close:{stats:{totalSales:0,riderCashReceived:1650},closing:{expected:1650,actual:1650,variance:0}}});
  await by('View closing report').click();
  await p.getByText('The saved closing report is unavailable.').waitFor();
  assert.equal(await p.locator('#closing-preview').count(),0);
  assert.equal(await by('Reprint').count(),0);
  await p.locator('dialog button').first().click();
  await p.evaluate(()=>{window.test.close.stats.totalTransactions=0});
  await by('View closing report').click();
  await p.getByText('The saved closing report is unavailable.').waitFor();
  assert.equal(await by('Reprint').count(),0);
  await p.locator('dialog button').first().click();
  await p.evaluate(()=>{window.test.close.stats.paymentBreakdown=[{method:'Rider receipts',amount:1650}]});
  await by('View closing report').click();
  await p.frameLocator('#closing-preview').getByText('Synthetic shop').waitFor();
  await p.screenshot({path:path.join(dir,'closing.png')});
  await p.locator('dialog button').first().click();
  const copy=by('Copy invoice ID SALE-1797685021469');
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async v=>{window.copied=v}},configurable:true}));
  await copy.press('Enter');
  assert.equal(await p.evaluate(()=>window.copied),'SALE-1797685021469');
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('Denied')}}}));
  await copy.click();
  assert.equal(await p.getByLabel('Copy manually').inputValue(),'SALE-1797685021469');
  assert(!await p.evaluate(()=>window.leaked));
  console.log('PASS saved close preview with day adapter and copy success/denial');
 }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
