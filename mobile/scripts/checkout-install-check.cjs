// Run under the shared qualification lock. Requires Playwright and an isolated Customer build.
// node mobile/scripts/checkout-install-check.cjs DIST EVIDENCE browser|standalone [before]
const { chromium } = require('playwright')
const express = require('../../server/node_modules/express')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const [dist, output, mode, comparison] = process.argv.slice(2)
const old = comparison === 'before'
const app = mode === 'standalone'
const slug = 'synthetic-test'
const address = 'Test address A'
const products = ['milk','tea'].map((id,i)=>({
  id, name: i ? 'Breakfast tea' : 'Garden milk', price: i ? '250.00' : '180.00',
  unit: i ? 'box' : 'bottle', ratio:1, available:'10', increment:'1', maximum:null,
  category:'Test pantry', revision: (i?'a':'b').repeat(64)
}))
const shop = {slug, id:'qa-shop', name:'Synthetic store', fulfillment:'hybrid', branchId:'test',
  delivery_area:{branch_latitude:33.693,branch_longitude:72.831,max_delivery_km:15}}
const wait = ms=>new Promise(r=>setTimeout(r,ms))
const sizes = [[360,740],[390,815],[500,760],[1280,880],[390,390]]
const submissions = []
let ctx, server
async function run(){
  assert(['browser','standalone'].includes(mode))
  assert(fs.existsSync(path.resolve(dist,'index.html')))
  const web = express()
  web.use(express.static(path.resolve(dist)))
  web.use((req,res)=>res.sendFile(path.resolve(dist,'index.html')))
  server = web.listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const base=origin+'/'+slug
  ctx=await chromium.launchPersistentContext('',{
    headless:true, executablePath:process.env.CHROMIUM_PATH, hasTouch:true, serviceWorkers:'block',
    args:['--disable-background-networking','--disable-sync','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',...(app?['--app='+base+'/login']:[])]
  })
  ctx.setDefaultTimeout(6500)
  await ctx.route('**/*',async route=>{
    const r=route.request(), u=new URL(r.url()), s=u.pathname
    if(u.origin!==origin) return route.abort()
    if(!s.startsWith('/api/')) return route.continue()
    const ok=json=>route.fulfill({json})
    if(s.endsWith('/info'))return ok({shop,settings:{minimum_order_amount:0}})
    if(s.endsWith('/catalogue'))return ok({products,ordering:true,checkout:true,inventoryCurrent:true,serial:1})
    if(s.endsWith('/session'))return ok({customer:'test-buyer',delivery:true})
    if(s.endsWith('/profile'))return ok({id:'test-buyer',name:'Buyer',address_line1:address,lat:33.694,lng:72.832})
    if(s.endsWith('/orders') && r.method()==='POST'){
      const body=r.postDataJSON()
      submissions.push({body,delivery:decodeURIComponent(r.headers()['x-delivery-destination']||'')})
      await wait(200)
      return ok({id:body.id})
    }
    if(s.endsWith('/orders'))return ok({zone:'Asia/Karachi',customer:'test-buyer',orders:[]})
    return ok({items:[],messages:[],data:[],threads:[],addresses:[],notifications:[],count:0})
  })
  await ctx.addInitScript(({slug,id})=>{
    // Control event timing without manipulating the app's visibility, dismissal or click logic.
    window.addEventListener('beforeinstallprompt',e=>{
      if(e.isTrusted){e.preventDefault();e.stopImmediatePropagation()}
    },true)
    const key=slug+':'+id+':hybrid'
    localStorage.setItem('shop.channel:'+slug,JSON.stringify({id,fulfillment:'hybrid'}))
    localStorage.setItem('mobile_customer:'+key,JSON.stringify({id:'test-buyer',name:'Buyer'}))
    localStorage.setItem('mobile_token:'+key,'synthetic-only')
    localStorage.setItem('mobile_tenant_id:'+key,id)
  },shop)
  const p=ctx.pages().find(q=>q.url().startsWith(origin))||ctx.pages()[0]||await ctx.newPage()
  const visit=async route=>{
    await p.goto(base+route)
    await wait(800)
    const skip=p.getByText('Skip for now',{exact:true})
    if(await skip.isVisible())await skip.tap()
  }
  for(const [sku,n] of [['milk',3],['tea',2]]){
    await visit('/products/'+sku)
    for(let i=1;i<n;i++)await p.getByLabel('Increase quantity').last().tap()
    await p.locator('.pdp-sticky-bar__cta').tap()
    await wait(500)
  }
  await visit('/cart')
  const seed=await p.evaluate(()=>({...localStorage}))
  const fire=()=>p.evaluate(()=>window.dispatchEvent(new Event('beforeinstallprompt',{cancelable:true})))
  const banner=p.getByText('Install oBo stores',{exact:true})
  const button=p.getByRole('button',{name:/Place Order/}).last()
  for(const [width,height] of sizes.slice().reverse()){
    const label=mode+'-'+width+'x'+height
    await p.setViewportSize({width,height})
    // Restore only the synthetic fixture in this disposable profile between independent orders.
    await p.evaluate(seed=>{for(const [k,v] of Object.entries(seed))localStorage.setItem(k,v)},seed)
    await visit('/cart')
    assert.equal(await p.evaluate(()=>matchMedia('(display-mode: standalone)').matches),app)
    const enter=async()=>{
      const proceed=p.getByRole('button',{name:/Proceed to Checkout/i})
      await proceed.evaluate(b=>b.scrollIntoView({block:'center',behavior:'instant'}))
      await wait(450)
      if(!old && height===390)await p.screenshot({path:path.join(output,label+'-cart-'+(await banner.isVisible()?'banner':'clear')+'.png')})
      await proceed.tap()
      await button.waitFor()
      await p.waitForFunction(()=>document.querySelector('textarea')?.value==='Test address A')
      await p.getByText(/cash on delivery only/i).first().waitFor()
    }
    const inspect=async phase=>{
      if(height<400)await p.locator('textarea').first().focus()
      await button.evaluate(b=>b.scrollIntoView({block:'start',behavior:'instant'}))
      await wait(450)
      const hit=await button.evaluate(el=>{
        const b=el.getBoundingClientRect()
        return {enabled:!el.disabled,visible:b.top>=0&&b.bottom<=innerHeight&&b.left>=0&&b.right<=innerWidth,
          clear:[18,b.width/2,b.width-18].every(x=>[3,b.height/2,b.height-3].every(y=>
            el.contains(document.elementFromPoint(b.x+x,b.y+y)))),floating:!!document.querySelector('.floating-cart-bar')}
      })
      const covered=old&&!app
      console.log(label,phase,JSON.stringify(hit))
      await p.screenshot({path:path.join(output,(old?'before-':'after-')+label+'-'+phase+'.png')})
      assert.equal(await banner.isVisible(),covered)
      assert.equal(hit.enabled,true);assert.equal(hit.visible,true);assert.equal(hit.clear,!covered)
      assert.equal(hit.floating,false)
      assert.match(await button.innerText(),/1,?040/)
      assert.equal(await p.locator('textarea').first().inputValue(),address)
      assert.equal(await p.evaluate(()=>localStorage.getItem('pwa_install_dismissed')),null)
    }
    await enter()
    await fire()
    await wait(2650)
    await inspect('delayed')
    if(old)continue // The previous cart action can also be covered in the shortest viewport.
    await p.goBack()
    await p.getByRole('button',{name:/Proceed to Checkout/i}).waitFor()
    await wait(450)
    assert.equal(await banner.isVisible(),!app)
    await enter()
    await wait(2350)
    await inspect('return')
    assert.equal(await p.evaluate(()=>localStorage.getItem('pwa_install_dismissed')),null)
    const prior=submissions.length
    await button.tap()
    await p.waitForURL('**/order-confirmed/*')
    await wait(450)
    assert.equal(submissions.length,prior+1)
    const {body,delivery}=submissions[prior]
    assert.equal(delivery,address)
    assert.equal(new URL(p.url()).pathname,'/'+slug+'/order-confirmed/'+body.id)
    assert.deepEqual(body.lines.map(l=>[l.id,l.qty]).sort(),[['milk','3'],['tea','2']])
    console.log('PASS',label,'one tap, one POST, matching confirmation, COD, address and basket')
  }
  if(!old){
    assert.equal(new Set(submissions.map(x=>x.body.id)).size,sizes.length)
    if(!app){
      await visit('/products');await fire();await banner.waitFor()
      await banner.locator('xpath=../..').getByText('✕',{exact:true}).tap()
      const key='pwa_install_dismissed'
      const t=await p.evaluate(k=>localStorage.getItem(k),key)
      assert(t)
      await visit('/products');await fire();await wait(2650)
      assert.equal(await banner.isVisible(),false)
      assert.equal(await p.evaluate(k=>localStorage.getItem(k),key),t)
      console.log('PASS eligible screen and remembered dismissal')
    }
  }
}
run().catch(e=>{console.error(e.stack.slice(0,850));process.exitCode=1}).finally(async()=>{
  await ctx?.close();server?.close()
})
