// Only component fixtures. All requests intercepted. No microphone, authentication or checkout submission.
const {chromium}=require('playwright'),path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict')
const root=path.resolve('mobile'),es=require(path.join(root,'node_modules/esbuild'))
async function main(){
 const mocks={
  AppContext:'export const useApp=()=>window.ctx',
  usePWAInstall:'export const usePWAInstall=()=>({canInstall:false})',
  CachedImage:'export default ()=>null',
  AppUpdateBootstrap:'export const requestAppUpdateCheck=()=>{}',
  firebaseNative:'export const isNativeAndroid=()=>false,triggerTestCrash=()=>{}',
  PermissionStatusSection:'export default ()=>null',
  VoiceOrderForm:'export default ()=> <div>Record adapter</div>',
  bridge:'export const catalogue=async()=>({products:[]})',
  api:`export const getFullImageUrl=x=>x,authApi={},customerApi={
    getProfile:async()=>({name:'Synthetic',address_line1:window.sent?.address_line1||'First stop'}),
    updateProfile:async d=>{if(!window.accept)throw Error('Offline fixture');window.sent=d;return d}
  }`
 }
 const bundle=await es.build({absWorkingDir:root,write:false,bundle:true,jsx:'automatic',define:{__APP_VERSION__:JSON.stringify(require(path.resolve('client/package.json')).version),'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},stdin:{loader:'tsx',resolveDir:root,contents:`
 import {createRoot} from 'react-dom/client'
 import {createBrowserRouter,RouterProvider,Link,Routes,Route} from 'react-router-dom'
 import {reducer,loadCart,initialState} from './src/context/AppContext.tsx'
 import {saveMobileSession} from './src/services/mobileSession'
 import Header from './src/components/Header'
 import Cart from './src/pages/Cart'
 import Voice from './src/pages/VoiceOrderPlace'
 import Account from './src/pages/AccountSettings'
 import {rememberShop} from './src/services/channel'
 const {shop,full,flag,service}=window.setup
 rememberShop(shop,{id:shop,fulfillment:service})
 window.exercise=()=>{
  const identity=id=>saveMobileSession(shop,{tenantId:shop,customerId:id,token:'fixture'})
  identity('lab')
  const item={id:'m',name:'Garden milk',productId:'m',price:180,available_stock:3,quantity:1,
    hybridQuote:{id:'m',price:'180',unit:'pack',increment:'1',revision:'sample'}}
  let s=reducer({...initialState,cart:[],offerBundles:[]},{type:'ADD_TO_CART',item})
  for(const quantity of [2,3,4])s=reducer(s,{type:'UPDATE_QTY',productId:'m',quantity})
  s=reducer(s,{type:'ADD_TO_CART',item})
  const limited=s.cart[0].quantity
  const reduced=reducer(s,{type:'UPDATE_QTY',productId:'m',quantity:2})
  s=reducer(reduced,{type:'ADD_TO_CART',item})
  identity('other')
  const other=loadCart().length
  identity('lab')
  history.replaceState(null,'','/second/cart')
  rememberShop('second',{id:'second',fulfillment:'hybrid'})
  saveMobileSession('second',{tenantId:'second',customerId:'lab',token:'fixture'})
  const away=loadCart().length
  history.replaceState(null,'','/'+shop+'/cart')
  return [other,away,loadCart()[0].quantity,s.cart[0].quantity,limited,reduced.cart[0].quantity]
 }
 const state={isLoggedIn:true,customerId:'lab',shop:{name:'Demo '+shop},loyalty:{},settings:{voice_ordering_enabled:flag},offerBundles:[],
   cart:full==='milk'?[{id:'m',name:'Garden milk',productId:'m',price:180,quantity:3,available_stock:3,
   hybridQuote:{id:'m',price:'180',unit:'pack',increment:'1',revision:'sample'}}]:full?[{id:'t',productId:'t',name:'Breakfast tea',price:90,quantity:1}]:[]}
 window.ctx={state,dispatch:a=>window.action=a,refreshLoyalty:()=>{},showToast:t=>window.notice=t,cartTotal:full==="milk"?540:full?90:0,cartTax:0,cartCount:full?1:0}
 saveMobileSession(shop,{tenantId:shop,customerId:'lab',token:'fixture'})
 const app=<><Link to={'/'+shop+'/checkout'}>Leave profile</Link><Link to={'/'+shop+'/account'}>Edit profile</Link><Routes>
 <Route path="/:shopSlug/cart" element={<><Header/><Cart/></>}/>
 <Route path="/:shopSlug/account" element={<Account/>}/>
 <Route path="/:shopSlug/voice" element={<Voice/>}/>
 <Route path="/:shopSlug/checkout" element={<div>Checkout boundary</div>}/>
 </Routes></>
 createRoot(document.getElementById('root')).render(<RouterProvider router={createBrowserRouter([{path:'*',element:app}])}/>)
 `},plugins:[{name:'lab',setup(x){
  x.onLoad({filter:/AppContext\.tsx$/},a=>({contents:fs.readFileSync(a.path,'utf8')+'\nexport {reducer,loadCart,initialState}',loader:'tsx'}))
  x.onResolve({filter:/.*/},a=>Object.hasOwn(mocks,path.basename(a.path))?{path:path.basename(a.path),namespace:'fixture'}:undefined)
  x.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:mocks[a.path],loader:'tsx',resolveDir:root}))
 }}]})
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true})
 try{
  const p=await browser.newPage({viewport:{width:390,height:840}})
  p.setDefaultTimeout(4500)
  const errors=[]
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}))
  async function open(route,full=false,service='hybrid',flag=true){
    const shop=service==='hybrid'?'a':'b'
    await p.goto('http://localhost/'+shop+'/'+route)
    await p.evaluate(f=>{window.setup=f;sessionStorage.setItem('myshop_cart_order_mode','voice')},{shop,full,service,flag})
    await p.addStyleTag({content:fs.readFileSync(path.join(root,'src/index.css'),'utf8')})
    await p.addScriptTag({content:bundle.outputFiles[0].text})
  }
  const snap=async name=>{if(process.env.B02_QA)await p.screenshot({path:path.join(process.env.B02_QA,'r5-'+name+'.png'),fullPage:true})}
  for(const [route,full,mode,flag] of [['voice',false,'hybrid',true],['cart?mode=voice',true,'hybrid',true],['voice',false,'cloud',false]]){
    await open(route,full,mode,flag)
    await p.getByText(full?'Breakfast tea':'Your cart is empty',{exact:true}).first().waitFor()
    assert(new URL(p.url()).pathname.endsWith('/cart'))
    assert.doesNotMatch(await p.locator('body').innerText(),/voice order|record adapter/i)
    const header=p.locator('.header-deliver-to')
    assert.match(await header.innerText(),/Shopping at/i)
    assert.match(await header.innerText(),mode==='hybrid'?/Demo a/:/Demo b/)
    assert.equal(await header.locator('button,a').count(),0)
    if(full){
      await snap('cart')
      await p.getByRole('button',{name:/Proceed to Checkout.*90/}).click()
      await p.getByText('Checkout boundary').waitFor()
      assert.equal(await p.evaluate(()=>window.ctx.state.cart.length),1)
    }
    console.log('PASS',mode,route,'cart without voice, shop label, cart lines',Number(full))
  }
  await open('voice',false,'cloud',true)
  await p.getByText('Record adapter').waitFor()
  console.log('PASS Cloud enabled direct voice route reaches adapter')
  await open('account')
  const address=p.getByPlaceholder('Street address')
  await address.waitFor()
  assert.equal(await address.inputValue(),'First stop')
  await p.getByText('Leave profile').click()
  await p.getByText('Edit profile').click()
  await address.fill('Second stop')
  await p.getByText('Unsaved changes',{exact:true}).waitFor({timeout:3500})
  let prompts=0
  const stay=d=>{prompts++;void d.dismiss()}
  p.on('dialog',stay)
  await p.getByText('Leave profile').click()
  for(let i=0;i<40 && !prompts;i++)await p.waitForTimeout(50)
  assert.equal(prompts,1)
  await p.waitForFunction(()=>location.pathname.endsWith('/account'))
  console.log('Link prompts',prompts,await p.evaluate(()=>history.state?.idx))
  await p.evaluate(()=>history.back())
  for(let i=0;i<40 && prompts<2;i++)await p.waitForTimeout(50)
  console.log('Back prompts total',prompts,await p.evaluate(()=>[location.pathname,history.state?.idx]))
  assert.equal(prompts,2)
  p.off('dialog',stay)
  assert.equal(await address.inputValue(),'Second stop')
  console.log('PASS profile link and history Back both declined. Draft retained.')
  const save=p.getByRole('button',{name:'Save changes'})
  await save.click()
  await p.waitForFunction(()=>window.notice==='Offline fixture')
  assert.equal(await address.inputValue(),'Second stop')
  await p.evaluate(()=>window.accept=true)
  await save.click()
  await p.waitForFunction(()=>window.notice==='Profile updated')
  assert.equal(await p.evaluate(()=>window.sent.address_line1),'Second stop')
  for(const label of ['Show','Hide']){
    const toggle=p.getByRole('button',{name:label+' passwords'})
    await toggle.click()
    assert.equal(await p.locator('input[type=password]').count(),label==='Show'?0:3)
  }
  await snap('profile')
  assert.equal(await p.getByText('Unsaved changes',{exact:true}).count(),0)
  await address.fill('Discard me')
  p.once('dialog',d=>d.accept())
  await p.getByText('Leave profile').click()
  await p.getByText('Checkout boundary').waitFor()
  await p.getByText('Edit profile').click()
  await p.waitForFunction(()=>document.querySelector('[placeholder="Street address"]')?.value==='Second stop')
  console.log('PASS discard and reopen returns last saved profile')
  await open('cart','milk')
  await p.getByText('Garden milk',{exact:true}).waitFor()
  assert.match(await p.locator('.item-price').innerText(),/540/)
  assert.match(await p.locator('.item-details small').innerText(),/3.*180.*pack/)
  assert(await p.getByRole('button',{name:'Increase quantity'}).isDisabled())
  await snap('milk')
  assert.deepEqual(await p.evaluate(()=>window.exercise()),[0,0,3,3,3,2])
  console.log('PASS 3 packs 540, fourth blocked in Cart and reducer, separate buyer/shop, original recovered')
  assert.deepEqual(errors,[])
  console.log('PASS profile failure retains address, retry persists to adapter, visibility toggled for three untouched inputs')
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
