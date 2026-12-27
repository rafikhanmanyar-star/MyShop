// Real React pages in Chromium, isolated HTTP fixtures, no hardware or external traffic.
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const root=path.resolve('client'),es=require(path.join(root,'node_modules/esbuild')),out=process.env.B02_QA;
async function run(){
 const mocks={
  edition:"export const hasFeature=x=>window.enabled; export const getSetupStatus=()=>({hybridOrders:false})",
  AuthContext:"export const useAuth=()=>({user:{id:'test',role:window.role}})",
  pageTitle:"export const useSetPageTitle=()=>{}",
  correctionsApi:"export const correctionsApi={requests:()=>fetch('/requests').then(r=>r.json())},CORRECTIONS_CHANGED_EVENT='changed'",
  shopApi:`export const heldSalesApi={list:()=>fetch('/api/shop/held-sales?status=all').then(r=>{if(!r.ok)throw Error('Unavailable');return r.json()})},
    shopApi={getSales:()=>fetch('/sales').then(r=>r.json())},procurementApi={},shiftsApi={},expensesApi={},khataApi={}`,
  CodDifferences:"export default ()=>null",ApprovalDetail:"export default ()=>null"
 };
 const bundle=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
 import React from 'react';
 import {createRoot} from 'react-dom/client';
 import {MemoryRouter,Routes,Route,Link} from 'react-router-dom';
 import Approvals from './src/pages/approvals/ApprovalsPage';
 import Source from './src/components/corrections/SourceView';
 import {sourceDocumentLink} from './src/components/corrections/sourceDocument';
 const target=sourceDocumentLink('POS','test-sale');
 createRoot(document.body).render(<MemoryRouter><Routes><Route path="/" element={<><Link to={target.to}>{target.label}</Link><Approvals/></>}/>
 <Route path="/accounting/source/:kind/:id" element={<Source/>}/></Routes></MemoryRouter>);
 `},plugins:[{name:'adapters',setup(b){
  b.onResolve({filter:/.*/},a=>{const name=a.path.split('/').at(-1);if(name in mocks)return {path:name,namespace:'mock'}});
  b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}))
 }}]});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
 try{
  for(const [role,enabled] of [['admin',false],['admin',true],['pos_cashier',true]]){
    const p=await browser.newPage(),calls=[],errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.clock.install();
    await p.route('**/*',r=>{
     const u=new URL(r.request().url());
     if(u.origin!=='http://127.0.0.1:28754')return r.abort();
     calls.push([r.request().method(),u.pathname]);
     if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<html><body></body></html>'});
     if(u.pathname.includes('held-sales'))return r.fulfill({status:503,json:{}});
     return r.fulfill({json:u.pathname==='/sales'?[{id:'test-sale',saleNumber:'SALE-TEST',grandTotal:430,totalPaid:500,changeDue:70}]:[]});
    });
    await p.goto('http://127.0.0.1:28754/');
    await p.evaluate(v=>Object.assign(window,v),{role,enabled});
    await p.addScriptTag({content:bundle.outputFiles[0].text});
    await p.getByText('Open source document').waitFor({timeout:5000});
    for(let i=0;i<3;i++){
      if(i)await p.clock.runFor(31000);
      for(let j=0;j<60;j++){
        if(calls.filter(c=>c[1]==='/requests').length>i &&
          (!enabled||role!=='admin'||calls.filter(c=>c[1].includes('held-sales')).length>i))break;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
    }
    const count=key=>calls.filter(c=>c[1]===key).length;
    assert.equal(count('/api/shop/held-sales'),role==='admin'&&enabled?3:0);
    assert.equal(count('/requests'),3);
    if(role==='admin'&&enabled){
      await p.getByRole('alert').waitFor({timeout:3000});
      assert(!(await p.locator('body').innerText()).includes('Held offline sales (0)'));
    }
    if(role==='admin'&&!enabled){
      await p.setViewportSize({width:1024,height:720});
      await p.evaluate(()=>{
        document.documentElement.style.zoom='125%';
        Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){
          if(!window.allowCopy)throw Error('Permission denied');
          window.lastCopy=text;
        }}});
      });
      await p.getByText('Open source document').focus();
      await p.keyboard.press('Enter');
      await p.getByText('SALE-TEST').waitFor({timeout:4000});
      assert(!/Reverse|Correct…/.test(await p.locator('body').innerText()));
      await p.screenshot({path:path.join(out,'source.png')});
      const copy=p.getByRole('button',{name:'Copy invoice ID SALE-TEST'});
      assert.equal(await copy.getAttribute('title'),'Copy invoice ID');
      await copy.focus();
      await p.keyboard.press('Enter');
      const fallback=p.getByLabel('Copy manually');
      await fallback.waitFor({timeout:3000});
      assert.equal(await fallback.inputValue(),'SALE-TEST');
      assert(await fallback.evaluate(e=>document.activeElement===e && e.selectionEnd-e.selectionStart===9));
      assert.equal(await p.getByText('Copied',{exact:true}).count(),0);
      await p.screenshot({path:path.join(out,'copy-denied.png')});
      await p.evaluate(()=>{window.allowCopy=true});
      await copy.focus();
      await p.keyboard.press('Space');
      await p.getByText('Copied',{exact:true}).waitFor({timeout:3000});
      assert.equal(await p.evaluate(()=>window.lastCopy),'SALE-TEST');
      await p.clock.runFor(1900);
      assert.equal(await p.getByText('Copied',{exact:true}).count(),0);
      await p.getByText('Back to journal').focus();
      await p.keyboard.press('Enter');
      console.log('PASS keyboard source at CSS 125%, denied manual selection and exact confirmed copy, keyboard Back');
      await p.getByText('Open source document').waitFor();
      assert.equal(count('/sales'),1);
    }
    assert(calls.every(c=>c[0]==='GET'));
    assert.deepEqual(errors,[]);
    console.log('PASS approvals',role,enabled,'held requests',count('/api/shop/held-sales'),'writes 0');
    await p.close();
  }
 } finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
