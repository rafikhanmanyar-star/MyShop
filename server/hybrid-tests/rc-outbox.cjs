// Synthetic browser and service boundary. Playwright intercepts every request.
const path=require('node:path'),assert=require('node:assert/strict'),fs=require('node:fs')
const {chromium}=require('playwright')
const root=path.resolve(__dirname,'../../client')
const esbuild=require(path.join(root,'node_modules/esbuild'))
const bundle=(edition)=>esbuild.buildSync({stdin:{resolveDir:root,contents:`
import {saleQueueAllowed,writeQueueAllowed} from './src/offline/browserQueue'
import {EDITION} from './src/config/edition'
import {apiClient} from './src/services/apiClient'
import {enqueueSyncJob,getPendingSyncJobs,getHeldOrDeclinedSyncJobs} from './src/offline/localDb'
import {processUnifiedOutbox} from './src/offline/syncEngine'
window.send=[]
apiClient.post=async (endpoint,body)=>{
 window.send.push({endpoint,body})
 const result=await window.submitSale(body)
 if(![200,201].includes(result.status))throw Object.assign(new Error('Service rejected sale'),{status:result.status,code:result.code})
 if(window.lost) throw new TypeError('Response interrupted')
 return {id:result.id}
}
window.lab={apiClient,EDITION,saleQueueAllowed,writeQueueAllowed,enqueueSyncJob,getPendingSyncJobs,getHeldOrDeclinedSyncJobs,processUnifiedOutbox}`},bundle:true,write:false,platform:'browser',format:'iife',define:{'import.meta.env':JSON.stringify({MODE:edition==='cloud'?'cloud':'standalone',VITE_MYSHOP_EDITION:edition})}}).outputFiles[0].text
module.exports=async({cases,api,id,other,dir,log,checkpoint})=>{
  const profile=fs.mkdtempSync(path.join(dir,'profile-'))
  const launch=async(edition)=>{
    const code=bundle(edition)
    const context=await chromium.launchPersistentContext(profile,{headless:true,executablePath:process.env.CHROMIUM_PATH,serviceWorkers:'block',args:['--disable-sync','--disable-background-networking','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
    try{
      const page=context.pages()[0]
      page.on('pageerror',e=>console.error(e.message.slice(0,120)))
      await context.route('**/*',r=>r.request().url()==='http://127.0.0.1:49119/'?r.fulfill({contentType:'text/html',body:'<title>Fixture</title>'}):r.abort())
      await page.goto('http://127.0.0.1:49119/')
      await page.addScriptTag({content:code})
      const flags=await page.evaluate(()=>[lab.EDITION,lab.saleQueueAllowed(),lab.writeQueueAllowed()])
      assert.deepEqual(flags,[edition,edition==='cloud',edition==='cloud'])
      console.log('edition',flags.join(' '))
      return page
    }catch(e){await context.close();throw e}
  }
  for(const step of ['offline','other','lost','retry','reopened']){
    const p=await launch('cloud')
    const shop=step==='other'?other:id
    try{
      await p.exposeFunction('submitSale',body=>api(shop,body))
      if(step==='offline')await p.context().setOffline(true)
      const result=await p.evaluate(async({cases,step,shop})=>{
        lab.apiClient.setAuth('fixture',shop)
        window.lost=step==='lost'
        if(step==='offline')for(const sale of cases)await lab.enqueueSyncJob({tenantId:shop,localId:sale.saleNumber,entityType:'sale',operation:'CREATE',payloadJson:JSON.stringify(sale),createdAt:new Date().toISOString()})
        const before=await lab.getPendingSyncJobs()
        if(step!=='other'||before.length===0)await lab.processUnifiedOutbox()
        return {before:before.map(z=>z.syncStatus),after:(await lab.getPendingSyncJobs()).map(z=>z.syncStatus),sent:window.send.map(z=>z.body.saleNumber)}
      },{step,cases,shop})
      log({step,...result})
      if(step==='other')assert.equal(result.before.length,0,'Foreign jobs shown to different shop')
      if(step==='offline')assert.deepEqual(result.after,['PENDING','PENDING'])
      if(step==='lost')assert.deepEqual(result.after,['FAILED','FAILED'])
      if(step==='retry'||step==='reopened')assert.deepEqual(result.after,[])
      assert.equal(result.sent.length,['lost','retry'].includes(step)?2:0)
      await checkpoint(step)
    }finally{await p.context().close()}
  }
}
