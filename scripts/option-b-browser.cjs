// Run against a built PWA using a fresh browser and loopback-only synthetic services.
const {chromium}=require('playwright'),express=require('../server/node_modules/express')
const path=require('node:path'),assert=require('node:assert/strict'),fs=require('node:fs')
const {once}=require('node:events')
async function run(){
 const app=express(),root=path.resolve(__dirname,process.env.OPTION_B_REVIEW==='1'?'../mobile/dist-review':'../mobile/dist'),trace=[],errors=[]
 let revision=1
 app.get('/sw.js',(_,res)=>res.type('js').set('Cache-Control','no-store').send(fs.readFileSync(path.join(root,'sw.js'),'utf8')+'\n// synthetic update '+revision))
 app.use(express.static(root))
 app.use(express.json())
 app.use('/api',(req,res)=>{
   const slug=req.get('x-shop-slug'),url=req.path
   const token=(req.get('authorization')||'').split(' ')[1]
   if(url.endsWith('/auth/login')){
     const id=req.body.phone.endsWith('1')?'first':'second'
     return res.json({token:slug+'-'+id,tenantId:slug,customerId:id,name:id,phone:req.body.phone})
   }
   if(url.endsWith('/info'))return res.json({shop:{id:slug,name:'Shop '+slug,slug,fulfillment:slug==='native'?'cloud':'hybrid'},settings:{delivery_fee:0}})
   if(url.endsWith('/orders')){
     const shop=url.startsWith('/store/')?url.split('/')[2]:slug
     const user=token?.split('-')[1]
     trace.push([shop,user,url.startsWith('/store/')?'hybrid':'cloud'])
     if(!token||token!==shop+'-'+user||((shop==='native')===url.startsWith('/store/')))errors.push(url)
     return res.json({items:[],hasMore:false,customer:user,orders:[]})
   }
   if(url.endsWith('/catalogue'))return res.json({inventoryCurrent:true,ordering:true,products:[
     {id:'test',category:'Food',unit:'pack',price:'180',available:'8',increment:'1',name:'Fixture milk',revision:'a'.repeat(64)},
     {id:'deal-pair',category:'Offers',unit:'bundle',price:'320',available:'4',increment:'1',name:'Fixture pair',revision:'b'.repeat(64),
       parts:[{id:'test',quantity:2}]}]})
   res.status(404).json({error:'Fixture'})
 })
 app.use((_,res)=>res.sendFile(path.join(root,'index.html')))
 const server=app.listen(0,'127.0.0.1')
 let browser
 try{
   await once(server,'listening')
   const base='http://127.0.0.1:'+server.address().port
   browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
   const ctx=await browser.newContext({viewport:{width:390,height:850}})
   const p=await ctx.newPage()
   p.setDefaultTimeout(9000)
   p.on('pageerror',e=>errors.push(e.message.slice(0,60)))
   const visit=async target=>{
     await p.goto(base+target)
     await p.waitForTimeout(650)
     const skip=p.getByText('Skip for now',{exact:true})
     if(await skip.count())await skip.first().click()
   }
   const login=async(slug,n=1)=>{
     await visit('/'+slug+'/login')
     await p.fill('input[type=tel]','0300000000'+n)
     await p.fill('input[type=password]','1234')
     await p.click('button.btn-primary')
     await p.waitForURL(u=>!u.pathname.endsWith('login'))
   }
   const orders=async(slug,id,mode)=>{
     const i=trace.length
     await visit('/'+slug+'/orders')
     assert(trace.slice(i).some(t=>t.join('/')===[slug,id,mode].join('/')),slug+' orders')
   }
   await login('native')
   await orders('native','first','cloud')
   await login('paired')
   await orders('paired','first','hybrid')
   await orders('native','first','cloud')
   await visit('/paired/products/test')
   await p.locator('.pdp-sticky-bar__cta').click()
   await visit('/paired/cart')
   await p.getByText('Fixture milk').first().waitFor()
   console.log('PASS Cloud to Hybrid to Cloud, matching identities and service paths')
   await p.waitForFunction(()=>navigator.serviceWorker.controller!=null)
   const apiCache=await p.evaluate(async()=>{const names=await caches.keys();return names.filter(x=>x==='api-cache')})
   assert.deepEqual(apiCache,[])
   revision++
   await p.evaluate(async()=>{const reg=await navigator.serviceWorker.ready
     await new Promise((resolve,reject)=>{
       navigator.serviceWorker.addEventListener('controllerchange',()=>resolve(),{once:true})
       setTimeout(()=>reject(Error('update timeout')),8000)
       reg.update()
     })
   })
   await p.waitForTimeout(1200)
   await ctx.setOffline(true)
   await p.reload({waitUntil:'domcontentloaded'})
   await p.getByText('Fixture milk').first().waitFor()
   console.log('PASS service worker update, no API cache, saved cart on offline reload')
   await ctx.setOffline(false)
   const logout=async()=>{
     await p.locator('.user-icon-btn').first().click()
     await p.locator('button.logout').click()
     await p.waitForURL('**/login')
   }
   await logout()
   await login('paired',2)
   await orders('paired','second','hybrid')
   await visit('/paired/cart')
   assert.equal(await p.getByText('Fixture milk').count(),0)
   await logout()
   await login('paired')
   await visit('/paired/cart')
   await p.getByText('Fixture milk').first().waitFor()
   await visit('/paired/offers/deal-pair')
   await p.getByText('Included products').waitFor()
   await p.getByRole('button',{name:/Add offer to cart/}).click()
   await p.getByText('Fixture pair').first().waitFor()
   await p.getByRole('button',{name:/Proceed to Checkout/i}).click()
   await p.getByRole('button',{name:/Place Order.*320/i}).waitFor()
   console.log('PASS original offer detail, discounted bundle and checkout preview')
   assert.deepEqual(errors,[])
   console.log('PASS account switch hides the prior cart and restores it for the original customer')
 }finally{await browser?.close();server.closeAllConnections();server.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1})
