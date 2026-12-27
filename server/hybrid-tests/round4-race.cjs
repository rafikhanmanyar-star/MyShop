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
  reportsApi:"export const reportsApi={savedClosing:async id=>{const row=window.test.data.rows[window.test.data.closingIds.indexOf(id)];const snapshot=window.resolved?.[id]||await window.hold(id);window.resolved??={};window.resolved[id]=snapshot;return {id,snapshot,openedAt:row[0],closedAt:row[1],businessDate:row[0].slice(0,10),openingCash:row[3]}},reportData:async()=>{if(window.test.fail){window.test.fail=false;throw Error('Read failed. Synthetic reference')}return window.test.data}}",
  shopApi:"export const dayApi={z:id=>window.hold(id),savedClosing:id=>window.hold(id)}",
  shiftZSlip:"export const shiftZSlipHtml=async()=>''",
  printDocument:"export const printDocument=async()=>{throw Error('Hardware disabled')}",
  edition:"export const EDITION=window.test.mode||'simple',hasFeature=()=>true",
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
  const data={columns:['Opened','Closed','Cashier','Opening','Expected','Actual','Variance','Status'],
    rows:[['2026-12-19 07:48:50','2026-12-19 11:01:39','Test',0,1650,1650,0,'closed'],['2026-12-19 16:07:49','2026-12-20 10:00:00','Test',1650,3080,3080,0,'closed']],total:2,closingIds:['A','B']};
  const snapshots=[1650,3080].map(n=>JSON.parse(fs.readFileSync(path.join(dir,'day-'+n+'.json'),'utf8')));
  const results=[];
  for(const reverse of [false,true])for(const reject of [false,true]){
    const [a,b]=reverse?[1,0]:[0,1],first=data.closingIds[a],second=data.closingIds[b];
    await mount({category:'cash_shift',slug:'shift-closing-z-report',title:'Shift closing',data});
    await p.evaluate(()=>{window.pending={};window.hold=id=>new Promise((resolve,reject)=>pending[id]={resolve,reject})});
    await p.locator('tbody tr').nth(a).locator('td').nth(2).click();
    await p.getByText('← Back to results',{exact:true}).press('Enter');
    await p.locator('tbody tr').nth(b).press('Enter');
    await p.evaluate(([id,s])=>pending[id].resolve(s),[second,snapshots[b]]);
    const frame=p.frameLocator('#closing-preview').locator('body');
    await frame.getByText('Synthetic shop').waitFor();
    await p.evaluate(([id,s,fail])=>fail?pending[id].reject(Error('test')):pending[id].resolve(s),[first,snapshots[a],reject]);
    await p.waitForTimeout(160);
    let visible='unavailable',target='disabled';
    if(await p.locator('#closing-preview').count()){
      const read=async()=> (await frame.innerText()).includes('3,080')?'B':'A';
      visible=await read();
      await p.evaluate(()=>{document.querySelector('#closing-preview').contentWindow.print=()=>window.printTarget=document.querySelector('#closing-preview').contentDocument.body.innerText.includes('3,080')?'B':'A'});
      await by('Reprint').click();
      target=await p.evaluate(()=>window.printTarget);
    }
    results.push({first,selected:second,reject,visible,target});
    console.log(JSON.stringify(results.at(-1)));
    await p.screenshot({path:path.join(dir,'race-'+first+'-'+reject+'.png')});
  }
  assert(results.every(x=>x.visible===x.selected&&x.target===x.selected));
  for(const mode of ['simple','network-main'])for(const fault of ['cashCollected','lowerRider','riderReceiptCount','riderCashReceived','amount','card','empty','scope','space','lostLayout','lostPair','noRefund','noHybrid','downgrade','legacyAmount','legacyCard','legacyEmpty','changed','denied','control']){
    const test={mode,category:'cash_shift',slug:'shift-closing-z-report',title:'Shift closing',data};
    await mount(test);
    await p.evaluate(([fault,s])=>{
      window.calls=0;
      window.hold=async id=>{
        const z=structuredClone(s);
        if(fault==='space')z.stats.paymentBreakdown[0].method='card ';
        else if(fault==='lostLayout'||fault==='lostPair'){
          delete z.stats.closingLayout;delete z.stats.drawerRefunds;
          if(fault==='lostPair')delete z.stats.riderCashReceived;
          else z.stats.riderCashReceived=100;
        }
        else if(fault==='noRefund')z.stats.totalRefundAmount=900;
        else if(fault==='noHybrid')Object.assign(z.stats.salesScope,{hybridCount:0,count:1});
        else if(fault==='amount')z.stats.paymentBreakdown[0].amount=1;
        else if(fault==='card')z.stats.paymentBreakdown[0].method='card';
        else if(fault==='empty')z.stats.paymentBreakdown=[];
        else if(fault==='scope')Object.assign(z.stats.salesScope,{counter:1,total:1041});
        else if(fault==='downgrade'){delete z.stats.closingLayout;z.stats.riderCashReceived=100}
        else if(fault.startsWith('legacy')){
          delete z.stats.drawerRefunds;delete z.stats.closingLayout;
          if(fault==='legacyAmount')z.stats.paymentBreakdown[0].amount=1;
          if(fault==='legacyCard')z.stats.paymentBreakdown[0].method='card';
          if(fault==='legacyEmpty')z.stats.paymentBreakdown=[];
        }
        else if(fault==='lowerRider')z.stats.riderCashReceived=100;
        else delete z.stats[fault];
        return z;
      };
    },[fault,snapshots[1]]);
    await by('View closing report').nth(1).click();
    const unavailable=p.getByRole('alert').filter({hasText:/unavailable/i});
    if(['changed','denied','control'].includes(fault)){
      const body=p.frameLocator('#closing-preview').locator('body');
      await body.getByText('Synthetic shop').waitFor();
      await p.evaluate(fault=>{
        const frame=document.querySelector('#closing-preview');
        frame.contentWindow.print=()=>{window.calls++;window.sent=frame.contentDocument.body.innerText};
        if(fault==='changed')window.resolved.B.stats.riderCashReceived=100;
        if(fault==='denied'){delete window.resolved.B;window.hold=async()=>{throw Error('403')}}
      },fault);
      await by('Reprint').click();
    }
    if(fault!=='control'){
      await unavailable.waitFor();
      assert.equal(await by('Reprint').count(),0);
    }
    const proof=await p.evaluate(()=>({calls:window.calls,text:window.sent}));
    assert.equal(proof.calls,Number(fault==='control'));
    if(proof.calls){assert(!/undefined|NaN/.test(proof.text));for(const term of ['3,080','430','1,000','1,650','Balanced'])assert(proof.text.includes(term),term)}
    console.log(JSON.stringify({mode,fault,...proof}));
    if(fault==='lowerRider'||fault==='control')await p.screenshot({path:path.join(dir,mode+'-'+fault+'.png')});
    await p.getByText('← Back to results',{exact:true}).press('Escape');
    await by('View closing report').nth(1).waitFor();
  }
 for(const mode of ['simple','network-main']){
    const equal=structuredClone(data);
    equal.rows[0]=[...equal.rows[1]];
    await mount({mode,category:'cash_shift',slug:'shift-closing-z-report',title:'Shift closing',data:equal});
    await p.evaluate(s=>{window.hold=async()=>s;window.calls=[]},snapshots[1]);
    for(const i of [1,0,1]){
      await by('View closing report').nth(i).click();
      const frame=p.locator('#closing-preview');
      await p.frameLocator('#closing-preview').getByText('Synthetic shop').waitFor();
      await frame.evaluate(f=>f.contentWindow.print=()=>window.calls.push(f.dataset.shift));
      await by('Reprint').click();
      await p.getByText('← Back to results',{exact:true}).click();
    }
    const ids=await p.evaluate(()=>window.calls);
    assert.deepEqual(ids,['B','A','B']);
    console.log(JSON.stringify({mode,equalTotals:3080,ids}));
 }
 }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
