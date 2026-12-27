import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const client=resolve('../client');
const {chromium}=require('playwright');
const {buildSync}=require(join(client,'node_modules/esbuild'));
const evidence=resolve('../docs/hybrid-wp04/evidence');
mkdirSync(evidence,{recursive:true});

// Render the actual inventory component in isolation with the standalone API client.
export function ownerHarness(app){
  const result=buildSync({
    absWorkingDir:client,entryPoints:[],stdin:{contents:`
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {PublicationControl} from './src/components/shop/inventory/Publication';
      createRoot(document.getElementById('root')).render(<PublicationControl/>);
    `,resolveDir:client,loader:'tsx'},
    bundle:true,write:false,outdir:'test-only',define:{'import.meta.env':'{"DEV":true}', 'process.env.NODE_ENV':'"production"'}
  });
  app.get('/operator',(_req,res)=>res.type('html').send('<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{font-family:system-ui}</style><link rel="stylesheet" href="/operator.css"><div id="root"></div><script src="/operator.js"></script>'));
  for(const file of result.outputFiles){
    const kind=file.path.endsWith('.css')?'css':'js';
    app.get('/operator.'+kind,(_req,res)=>res.type(kind).send(file.text));
  }
}
export async function start(){
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
    args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=async(width,origin,headers={})=>{
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    const p=await browser.newPage({viewport:{width,height:width<600?844:960},serviceWorkers:'block'});
    p.setDefaultTimeout(7000);
    await p.route('**/*',r=>{
      if(new URL(r.request().url()).origin!==origin)return r.abort();
      return r.continue({headers:{...r.request().headers(),...headers}});
    });
    return p;
  };
  return {page,close:()=>browser.close(),shot:async(p,name)=>{
    await p.evaluate(()=>document.fonts.ready);
    await p.screenshot({path:join(evidence,process.env.MYSHOP_EDITION+'-'+name+'.png'),fullPage:true});
  }};
}

export async function queueCheck(p,slug){
  const js=buildSync({
    stdin:{contents:`
      import {addPendingOrder,getAllPendingOrders} from './orderSyncStore';
      import {placeOrderOfflineFirst,processOrderQueue} from './orderSyncService';
      window.queueCheck=async shop=>{
        const payload={idempotencyKey:'synthetic',items:[]};
        await addPendingOrder(shop,payload);
        const before=await getAllPendingOrders();
        const result=await placeOrderOfflineFirst(shop,payload);
        const processed=await processOrderQueue();
        const after=await getAllPendingOrders();
        return {before,after,result,processed};
      }
    `,resolveDir:resolve('../mobile/src/services')},bundle:true,write:false,
    define:{'import.meta.env':'{}'}
  }).outputFiles[0].text;
  await p.addScriptTag({content:js});
  const {before,after,result,processed}=await p.evaluate(s=>window.queueCheck(s),slug);
  assert.equal(result.synced,false);
  assert.equal(result.error,'Ordering unavailable');
  assert.equal(processed.processed,0);
  assert.equal(before.length,1);
  assert.deepEqual(after,before);
}
