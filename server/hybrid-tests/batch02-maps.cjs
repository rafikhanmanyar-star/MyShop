const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('path')
const es=require(path.resolve('client/node_modules/esbuild'))
async function test(){
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true})
 try{
 for(const app of ['mobile','rider','client']){
  const root=path.resolve(app)
  const js=es.buildSync({absWorkingDir:root,stdin:{resolveDir:root,loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {DeliveryMap,liveFix} from './src/components/${app==='client'?'shop/order-center/':''}DeliveryMap'
    const root=createRoot(document.querySelector('main'))
    window.ageOK=age=>liveFix({lat:33.67,lng:72.854,at:100000-age},100000)
    window.draw=(age=0,offline=false,lat=33.67)=>root.render(<DeliveryMap lat={lat} lng={72.86} offline={offline}
       fix={age===null?null:{at:Date.now()-age,lat:lat-0.004,lng:72.854}}/>)
    window.draw()
  `},jsx:'automatic',bundle:true,write:false,loader:{'.css':'empty'}}).outputFiles[0].text
  const page=await browser.newPage({viewport:{width:365,height:340}})
  page.setDefaultTimeout(4500)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.stack.slice(0,460)))
  let success=true
  await page.route('**/*',r=>r.request().isNavigationRequest()?r.fulfill({contentType:'text/html',body:'<meta charset="UTF-8"><body style="margin:0;font:15px Arial"><main style="height:300px"></main><p>Isolated '+app+' test · Synthetic tiles</p>'}):
    (r.request().url().startsWith('https://tile.openstreetmap.org/')&&success?r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#e1eee7"/><path d="M128 0V256M0 128H256" stroke="white" stroke-width="5"/></svg>'}):r.abort()))
  await page.goto('http://127.0.0.1:39120')
  await page.addStyleTag({path:path.join(root,'node_modules/leaflet/dist/leaflet.css')})
  await page.addScriptTag({content:js})
  const check=async (msg,n)=>{
    await page.getByRole('status').filter({hasText:msg}).waitFor()
    await page.waitForFunction(n=>document.querySelectorAll('.leaflet-overlay-pane path').length===n,n)
  }
  await check(/Blue.*Green/,2)
  await page.screenshot({path:path.join(process.env.B02_QA,app+'-gps.png')})
  assert.deepEqual(await page.evaluate(()=>[-1,0,59999,60000,60001].map(window.ageOK)),[false,true,true,false,false])
  await page.evaluate(()=>draw(60001));await check('out of date',1)
  await page.evaluate(()=>draw(null));await check('Rider location unavailable',1)
  await page.evaluate(()=>draw(0,true));await check('Reconnecting',1)
  await page.evaluate(()=>draw(0,false,33.57));await check(/Blue.*Green/,2)
  await page.evaluate(()=>draw(0,false,92));await check('Delivery pin unavailable',0)
  success=false
  await page.evaluate(()=>draw(0,false,33.51));await check('Map unavailable',2).catch(async e=>{console.log(await page.locator('body').innerText(),errors);throw e})
  success=true
  await page.evaluate(()=>draw(0,false,33.52));await check(/Blue.*Green/,2)
  await page.evaluate(()=>draw(null));await check('Rider location unavailable',1)
  await page.evaluate(()=>draw(0));await check(/Blue.*Green/,2)
  assert.deepEqual(errors,[])
  console.log('PASS',app,'Leaflet two pins, stale GPS, absent GPS, offline, invalid pin, tile failure and recovery, marker removal and return')
  await page.close()
 }
 }finally{await browser.close()}
}
test().catch(e=>{console.error(e.message.substring(0,400));process.exitCode=1})
