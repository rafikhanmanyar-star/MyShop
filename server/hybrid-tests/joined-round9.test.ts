import {beforeAll,afterAll,it,expect,describe,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import express from 'express';
import {createShop,services,purchase,assertBooks} from '../services/corrections/test/kit.js';
import {figures,rowCounts,terminal,sellLines} from '../services/corrections/test/saleKit.js';
import {Control} from '../hybrid/registry.js';
import {enroll} from '../hybrid/enroll.js';
import {mapLocalBranch} from '../hybrid/capture.js';
import {migrateFoundation} from '../hybrid/migrate.js';
import {scoped,digest} from '../hybrid/store.js';
import {Connector,exchange} from '../hybrid/connector.js';
import {hostExtension,readiness} from '../hybrid/catalogueSync.js';
import {PrivateVolume,localPreview,localUpload,sender,receiver,gatewayRead} from '../hybrid/media.js';

import {migrateOrders} from '../hybrid/orderSchema.js';
import {evidence as fingerprintOrder,act,expire,expiryLoop,outcome,ttl} from '../hybrid/orders.js';
import {quote,open} from '../hybrid/quote.js';
import {PASSWORD} from '../services/corrections/test/kit.js';
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {enqueue,maxIntentBytes} from '../hybrid/queue.js';
const env=process.env,mode=env.MYSHOP_EDITION!,network=mode==='network';
const home='group_a_'+mode,dir=env.GA_TLS_DIR!;
const s={tenant:mode,branch:'east',installation:'pc-'+mode};
const opt={MYSHOP_EDITION:mode,MYSHOP_MODE:network?'network-main':'simple',MYSHOP_HYBRID_ENABLED:'true'};
const path=(file:string)=>join(dir,mode+file);
const run=(bin:string,...args:string[])=>execFileSync(bin,args,{windowsHide:true});
const proof=(v:any)=>JSON.stringify(v);

describe.skipIf(env.GA_PHASE!=='5')('WP05 '+mode,()=>{
 let lab:any,browser:any,local:any,host:any,editor:any,worker:any,reader:any,admin:any,control:any,
  server:any,remote:any,shop:any,S:any,api:any,web:any,origin:string,base:string,headers:any,cash:any,deniedReceipt:any,
  till:string,branch:string,offset=0,cloud:any,volume:PrivateVolume,storage:PrivateVolume,uploads=0;
 let rules:any,online:any,live=true,clock:number|undefined;
 let identity:any,identityDb:any,realStore:any;
 let posWorker:typeof import('../services/reporting/reportExportWorker.js');
 let posReports:typeof import('../services/reporting/reportQueryRunner.js');
 const alice=randomUUID(),carla=randomUUID(),bob=randomUUID();
 const sku='same-product',rice='rice',tea='tea',extra='off';
 const request=(input?:any,h=headers)=>fetch(base+'/api/shop/publication',{method:input?'PUT':'GET',headers:h,body:input?proof(input):undefined});
 const update=async(input?:any)=>{
   const r=await request(input);
   const body=await r.text();
   expect(r.status,proof(input)?.slice(0,100)+' '+body.slice(0,110)).toBe(200);
   return JSON.parse(body);
 };
 const product=(opts:any={},id=sku)=>update({action:'product',id,ratio:1,suspended:false,visible:null,...opts});
 const read=async()=> (await fetch(origin+'/api/store/'+mode+'/catalogue')).json();
 const bridge=(versions=[2,1],pool=worker)=>new Connector({pool,env:opt,remote,readEpoch:lab.epoch,versions,catalogue:sender(pool,s,volume),localOrders:{...rules,pool}});
 let activeConnector:Connector|undefined;
 const sync=async(versions=[2,1])=>{expect(await (activeConnector&&versions.join()==='2,1'?activeConnector:bridge(versions)).once()).toBe('synchronized')};
 const H=(fn:any)=>scoped(reader,s,fn);
 const listen=async(app:any)=>{
   const server=app.listen(0,'127.0.0.1');await once(server,'listening');
   return [server,'http://127.0.0.1:'+server.address().port];
 };
 const q=async(sql:string,...params:any[])=>(await local.query(sql,params)).rows;
 const image=async(label:string,color:string)=>{
   const svg='<svg width="480" height="360" xmlns="http://www.w3.org/2000/svg"><rect width="480" height="360" rx="22" fill="#f7f5ef"/><ellipse cx="240" cy="314" rx="100" ry="10" fill="#dad6cb"/><path d="M155 43H325L341 308H139Z" fill="'+color+'"/><path d="M155 55H325M146 289H334" stroke="#ffffff" opacity=".55" stroke-width="4"/><circle cx="240" cy="146" r="63" fill="#fff6cd"/><path d="M240 190Q155 75 240 142Q325 75 240 190" fill="'+color+'"/><text x="240" y="255" fill="white" font-family="Arial" font-size="32" font-weight="bold" text-anchor="middle">'+label+'</text></svg>';
   return (await sharp(Buffer.from(svg)).png().withMetadata().toBuffer()).toString('base64');
 };
 let resumeFixtureAdmin:()=>Promise<void>;
 beforeAll(async()=>{
   lab=await import('./helpers.mjs');
   local=await lab.database(home);host=await lab.database('group_a_old');
   Object.assign(env,opt,{JWT_SECRET:randomUUID(),DATABASE_URL:'postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+home});
   await (await import('../scripts/run-migrations.js')).runMigrations();
   S=await services();
   if(!(await host.query("select from pg_roles where rolname='hybrid_editor'")).rowCount){
     expect(env.PGPASSWORD).toMatch(/^[a-f0-9]{32}$/);
     for(const role of ['hybrid_editor','hybrid_reader'])await host.query("CREATE ROLE "+role+" LOGIN NOBYPASSRLS PASSWORD '"+env.PGPASSWORD+"'");
   }
   await migrateFoundation(local,'shop');
   if(!(await host.query("select from pg_namespace where nspname='hybrid'")).rowCount)await migrateFoundation(host,'host');
   for(let n=0;n<2;n++){
     await migrateOrders(local,'shop');await migrateOrders(host,'host');
   }
   editor=await lab.role(home,'hybrid_editor');worker=await lab.role(home,'hybrid_worker');
   reader=await lab.role('group_a_old','hybrid_reader');cloud=await lab.role('group_a_old','hybrid_worker');
   admin=new Control(await lab.role('group_a_old','hybrid_control'),lab.owner);
   const ctl=await lab.role(home,'hybrid_control');
   control=new Control(ctl,lab.owner);
   volume=new PrivateVolume(path('originals'));storage=new PrivateVolume(path('volume'));
   const transfer=receiver(storage);
   server=await lab.listen(cloud,exchange(outcome,[2,1],{...hostExtension(async(c,binding,data)=>{
     uploads++;return transfer(c,binding,data);
   }),orders:true,staff:(c,input)=>realStore.staff(c,input)}));
   remote=server.remote(s,network?'c':'b');
   await enroll(ctl,opt,remote,lab.owner,await admin.approve(s,remote.fingerprint),lab.epoch);
   shop=await createShop(S.db,'public');
   if(['r1','r2'].includes(env.WP5_SUITE!)){
     await q("UPDATE shop_warehouses SET id='main' WHERE id=$1",shop.warehouseId);
     shop.warehouseId='main';
   }
   till=await terminal(S.db,shop);
   if(network || (env.WP5_EXAMPLE!=='610' && env.WP5_CONTINUOUS!=='1') || env.WP5_SUITE!=='delivery')
     await S.shifts.startShift(shop.tenantId,shop.cashier,till,0);
   branch=(await q('SELECT branch_id FROM shop_terminals WHERE id=$1',till))[0].branch_id;
   await mapLocalBranch(local,s,shop.tenantId,branch);
   await admin.change(s,'resume',1);await control.change(s,'resume',1);
   const session=async(userId:string,role:string,terminalId:string|null)=>{
     const token=jwt.sign({userId,role,tenantId:shop.tenantId},env.JWT_SECRET!,{expiresIn:'1h'});
     await q("INSERT INTO user_sessions(id,user_id,tenant_id,token,expires_at,pos_terminal_id) VALUES($1,$2,$3,$4,now()+interval '1 hour',$5) ON CONFLICT(user_id,tenant_id) DO UPDATE SET token=EXCLUDED.token,expires_at=EXCLUDED.expires_at,pos_terminal_id=EXCLUDED.pos_terminal_id",randomUUID(),userId,shop.tenantId,token,terminalId);
     return {authorization:'Bearer '+token,'content-type':'application/json','x-branch-id':branch};
   };
   // A real sign-in can revoke the original test API session. Keep the same
   // synthetic actor and registered terminal when resuming API assertions.
   resumeFixtureAdmin=async()=>{Object.assign(headers,await session(shop.owner,'admin',null))};
   if(env.WP5_CONTINUOUS==='1')deniedReceipt=await session(shop.accountant,'accountant',null);
   headers=await session(shop.owner,'admin',null);cash=await session(shop.cashier,'pos_cashier',network?till:null);
   if(network){
     const main=randomUUID(),device=randomUUID(),token=randomUUID();
     await q("INSERT INTO shop_terminals(tenant_id,branch_id,name,code,device_id) VALUES($1,$2,'Main PC','T-MAIN-01',$3)",shop.tenantId,branch,main);
     await q('UPDATE shop_terminals SET device_id=$1,device_token_hash=$2 WHERE id=$3',device,digest(token),till);
     headers['x-myshop-device-id']=main;
     Object.assign(cash,{'x-myshop-device-id':device,'x-myshop-device-token':token});
   }
   const schedule={zone:'Asia/Karachi',weekly:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{order:[[0,1440]],delivery:[[0,1440]]}])),holidays:[],closures:[]};
   rules={enabled:()=>live,schedule,offers:[{id:'duo',channel:'online',components:[{id:sku,quantity:1},{id:sku,quantity:1}],price:350,from:0,until:4e12}],
     now:()=>clock??Date.now(),pool:worker,binding:s,warehouse:shop.warehouseId};
   online={...rules,pool:cloud,now:()=>Date.now()+offset,enabled:async()=>live,
     authenticate:async(scope:any,key:string)=>scope.tenant!==mode?null:key===alice?'Alice':key===bob?'Bob':key===carla?'Carla':null};
   if(env.WP5_SUITE==='delivery'){
     rules.posting={pos:local,tenant:shop.tenantId,branch,cashCode:'11180',differenceCode:'11181',epoch:lab.epoch};
     rules.authorize=(await import('../hybrid/runtime.js')).orderOperatorAccess([shop.cashier]);
     delete env.GOOGLE_MAPS_API_KEY;delete env.GOOGLE_MAPS_SERVER_KEY;
     online.position=async()=>({lat:33.70,lng:73.01});
     online.rider=async(_:any,key:string)=>key===carla?'driver-'+mode:key===bob?'other-driver':null;
   }
   env.CLIENT_DIST_PATH=resolve('../client/dist-standalone');
   const {createApp}=await import('../api/app.js');
   const app=createApp({editor,binding:s,upload:localUpload(volume),thumbnail:localPreview(volume)},rules);
   const wrap=app;
   [api,base]=await listen(wrap);
   if(env.R4_UI_DIR)posWorker=await import('../services/reporting/reportExportWorker.js');
   if(env.WP5_CONTINUOUS==='1')posReports=await import('../services/reporting/reportQueryRunner.js');
   // Load an independent cloud edition router, as in a separate hosted process.
   vi.resetModules();env.MYSHOP_EDITION='cloud';delete env.MYSHOP_MODE;
   if(env.WP5_SUITE==='delivery'&&env.WP5_EXAMPLE==='610'){
     const localURL=env.DATABASE_URL;
     identity=await createRequire(import.meta.url)('./identity.cjs')(s,shop.warehouseId);
     // Keep the compiled Cloud identity graph separate from lazy local POS imports.
     const cloudModule=(name:string)=>import(/* @vite-ignore */ new URL('../dist/'+name+'.js',import.meta.url).href);
     const {createApp:createIdentity}=await cloudModule('api/app');
     const identityApp=createIdentity();
     identityDb=(await cloudModule('services/databaseService')).getDatabaseService();
     const {hosted}=await cloudModule('hybrid/hosted');
     const url=(role:string)=>'postgresql://'+role+':'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/group_a_old';
     realStore=hosted({enabled:true,binding:s,volume:path('volume'),slug:mode,tenantId:identity.tenant,
       name:'Test Market',warehouse:shop.warehouseId,schedule:rules.schedule,offers:rules.offers,entitledUntil:4e12,
       worker:url('hybrid_worker'),reader:url('hybrid_reader'),cert:join(dir,'host.crt'),key:join(dir,'host.key'),ca:join(dir,'ca.crt')});
     activeConnector=bridge();
     rules.staff=(input:any)=>activeConnector!.staff(input);
     identity.app=identityApp;
     env.DATABASE_URL=localURL;
   }
   const {storefront}=await import('../hybrid/storefront.js');
   const directory=new Map([[mode,{binding:s,online,name:network?'Market Lane':'Grove Market'}]]);
   directory.set('other',{name:'Second shop',binding:{tenant:'other-'+mode,branch:'east',installation:'other-'+mode},online:{...online,
     authenticate:async(_:any,key:string)=>key===bob?'Bob':null}});
   if(network)directory.set('simple',{binding:{tenant:'simple',branch:'east',installation:'pc-simple'},name:'Grove Market'});
   const store=express();
   if(identity){
     store.use((req,res,next)=>{
       if(!/^\/api\/(mobile|rider|auth|shop)\//.test(req.path))return next();
       req.headers.host='api.staging.invalid';delete req.headers.origin;delete req.headers.referer;
       identity.app(req,res,next);
     });
     store.use((req,res,next)=>identity.active?realStore.app(req,res,next):next());
   }
   store.use(storefront(reader,directory,gatewayRead(storage),()=>Date.now()+offset));
   Object.assign(env,opt);
   const dist=resolve('../mobile/dist');
   store.use(express.static(dist));store.use((_req,res)=>res.sendFile(join(dist,'index.html')));
   [web,origin]=await listen(store);

 });
 afterAll(async()=>{
   await browser?.close();api?.close();web?.close();server?.api.close();
   await realStore?.close();await identityDb?.close();
   await S?.db.close();await lab?.shutdown();
 });


 const call=async(path:string,body?:any,key=alice,version='1',slug=mode)=>fetch(origin+'/api/store/'+slug+path,{
   method:body?'POST':'GET',headers:{...(env.WP5_SUITE==='delivery'?{'x-delivery-destination':'Synthetic address 02','x-delivery-location':'[1.11,1.10]'}:{}),authorization:'Bearer '+key,'content-type':'application/json','x-hybrid-version':version},
   body:body?proof(body):undefined});
 const staff=async(id='',action?:string,version=1,h=headers)=>fetch(base+'/api/shop/hybrid-orders'+(id?'/'+id:''),{
   method:action?'POST':'GET',headers:h,body:action?proof({version,action}):undefined});
 const list=async(key=alice)=>(await (await call('/orders',undefined,key)).json()).orders;
 const card=(data:any,id=sku)=>data.products.find((x:any)=>x.id===id);
 const draft=async(qty='1',id=sku,more:string[][]=[])=>{
   const data=await read();
   return {id:randomUUID(),cart:randomUUID(),lines:[[id,qty],...more].map(([id,qty])=>({id,qty,revision:card(data,id).revision}))};
 };
 const send=async(d:any,key=alice)=>{const r=await call('/orders',d,key);expect(r.status,await r.text()).toBe(202)};
 const cancel=async(id:string,key=alice)=>call('/orders/'+id+'/cancel',{},key);
 const stock=async(id=sku)=>(await q('SELECT quantity_on_hand::float physical,quantity_reserved::float held FROM shop_inventory WHERE product_id=$1 AND warehouse_id=$2',id,shop.warehouseId))[0];
 const row=async(id:string)=>(await q('SELECT * FROM hybrid.orders WHERE id=$1',id))[0];
 const twice=async()=>{await sync();await sync()};
 const sale=(id=sku)=>sellLines(S.shop,shop,[[id,1,180]],{terminalId:till});
 const log=(kind:string,values:any)=>console.log('PROOF5 '+proof({mode,kind,...values}));
 it('maps a distinct warehouse and makes a real publication',async()=>{
   const tenant=shop.tenantId;
   await q("INSERT INTO categories(id,tenant_id,type,name) VALUES('fresh',$1,'product','Pantry'),('new',$1,'product','Seasonal')",tenant);
   for(const [id,name,unit,qty] of [[sku,'Garden milk','bottle',12],[tea,'Breakfast tea','box',14],[rice,'Basmati rice','kg',4.75],[extra,'Hidden item','pcs',1]]){
     await q("INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price) VALUES($1,$2,$3,$4,$2,'fresh',180,60)",tenant,id,name,unit);
     await purchase(S.procurement,shop,[{productId:id,qty,cost:60}]);
   }
   await q("INSERT INTO shop_brands(id,tenant_id,name) VALUES($1,$2,'Garden Dairy')",'brand-'+mode,tenant);
   await q("UPDATE shop_products SET brand_id=$1 WHERE id=$2 AND tenant_id=$3",'brand-'+mode,sku,tenant);
   await q('UPDATE shop_inventory SET quantity_reserved=2 WHERE product_id=$1',sku);
   const other=(await q("INSERT INTO shop_warehouses(tenant_id,name,code) VALUES($1,'West Annex','ANNEX') RETURNING id",tenant))[0].id;
   expect((await update()).categories.every((x:any)=>!x.enabled)).toBe(true);
   expect((await request({action:'warehouse',warehouse:'invalid'})).status).toBe(422);
   await update({action:'warehouse',warehouse:shop.warehouseId,safety:1});
   await product({visible:false},extra);

   await update({action:'category',id:'fresh',enabled:true});
   await product({maximum:3,price:190});
   await product({step:0.5},rice);
   await product({ratio:6},tea);
   await update({action:'image',id:sku,data:await image('MILK','#226883')});
   await twice();
   expect(await read()).toMatchObject({ordering:true,checkout:true});
   expect(card(await read()).available).toBe('9');
   expect((await staff()).status).toBe(200);
   const otherTenant='other-'+mode;
   await host.query("INSERT INTO hybrid.site(tenant,branch,installation,fingerprint,status) VALUES($1,'east',$1,$1,'active')",[otherTenant]);
   await host.query("INSERT INTO hybrid.catalogue(tenant,branch,items) SELECT $1,'east',items FROM hybrid.catalogue WHERE tenant=$2",[otherTenant,mode]);
   expect(card(await (await call('/catalogue',undefined,bob,'1','other')).json()).id).toBe(sku);
   expect((await call('/orders',undefined,alice,'1','other')).status).toBe(401);
 });
   const phone=async()=>{
     if(!browser){
       const {chromium}=createRequire(import.meta.url)('playwright');
       browser=await chromium.launch({executablePath:env.CHROMIUM_PATH,headless:true,args:[
         '--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
     }
     const ctx=await browser.newContext({viewport:{width:410,height:915},serviceWorkers:'block'});
     ctx.setDefaultTimeout(9000);
     await ctx.route('**/*',(r:any)=>[origin,base].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
     return ctx;
   };
   const tap=(p:any,name:string)=>p.getByRole('button',{name,exact:true}).first().click();
   const see=(p:any,t:string)=>p.getByText(t,{exact:false}).first().waitFor();
   // The same PWA login and checkout used by the supported app. Only identity is
   // simulated here. The full delivery suite covers real tokens in isolated databases.
   const visit=async(p:any,path:string)=>{
     await p.goto(origin+'/'+mode+path);await p.waitForTimeout(450);
     const skip=p.getByText('Skip for now',{exact:true});
     if(await skip.isVisible())await skip.click();
     const install=p.getByText('Install oBo stores',{exact:true});
     if(await install.isVisible())await p.getByText('✕',{exact:true}).last().click();
   };
   const signIn=async(ctx:any,key:string)=>{
     const customerId=key===bob?'Bob':key===carla?'Carla':'Alice';
     await ctx.route('**/api/mobile/**',(r:any)=>{
       const path=new URL(r.request().url()).pathname;
       if(path==='/api/mobile/'+mode+'/info')return r.fulfill({json:{shop:{id:shop.tenantId,slug:mode,name:'Market',fulfillment:'hybrid'},settings:{delivery_fee:0}}});
       if(path.endsWith('/auth/login'))return r.fulfill({json:{token:key,tenantId:shop.tenantId,customerId,name:customerId,phone:'03000000001'}});
       return r.fulfill({status:404,json:{error:'No native fallback'}});
     });
     const p=await ctx.newPage();await visit(p,'/login');
     await p.fill('input[type=tel]','03000000001');await p.fill('input[type=password]','1234');
     await p.click('button.btn-primary');await p.waitForURL((u:URL)=>!u.pathname.endsWith('/login'));
     return p;
   };
   const addItem=async(p:any,id=sku)=>{
     await visit(p,'/products/'+id);await p.locator('.pdp-sticky-bar__cta').click();await p.waitForTimeout(450);
   };
   const checkout=async(p:any)=>{
     await visit(p,'/cart');await p.getByRole('button',{name:/Proceed to Checkout/i}).click();
     await p.locator('textarea').first().fill('Synthetic address 01');
   };
   const place=(p:any)=>p.getByRole('button',{name:/Place Order/i}).click();
 if(['r1','r2'].includes(env.WP5_SUITE!)){
   const proofR=(kind:string,x:any)=>console.log('R1 '+proof({mode,kind,...x}));
   const shots=resolve('../docs/hybrid-wp05-'+env.WP5_SUITE+'/evidence');
   const shot=async(p:any,label:string)=>{
     mkdirSync(shots,{recursive:true});
     await p.screenshot({path:join(shots,mode+'-'+label+'.png'),fullPage:true});
   };
   const review=(p:any)=>p.getByText('Review revised order',{exact:true}).click();
   const route='**/api/store/'+mode+'/orders';
   it('R1.1 preserves a cart across reload and two tabs, lost ACK and simultaneous submit',async()=>{
     await twice();const ctx=await phone();
     try{
       const p=await signIn(ctx,alice);await addItem(p);await p.reload();await checkout(p);
       const b=await ctx.newPage();await visit(b,'/checkout');await b.locator('textarea').first().fill('Synthetic address 01');
       let writes=0,id='';
       await ctx.route(route,async(r:any)=>{
         if(r.request().method()!=='POST')return r.continue();
         writes++;const response=await r.fetch();id=(await response.json()).id;return r.abort('failed');
       });
       await Promise.all([place(p),place(b)]);
       await expect.poll(async()=>[p.url(),b.url()].some(u=>id&&u.endsWith(id)),{timeout:12000}).toBe(true);
       expect(writes).toBe(1);expect((await list()).filter((o:any)=>o.id===id)).toHaveLength(1);
       await twice();expect((await stock()).held).toBe(3);
       await cancel(id);await twice();expect((await stock()).held).toBe(2);
       await shot(p,'two-tabs');
     }finally{await ctx.close()}
   });
   it('R1.2 keeps the same intent after transport timeout and reload',async()=>{
     await twice();const ctx=await phone();
     try{
       const p=await signIn(ctx,alice);await addItem(p);await checkout(p);
       const calls:any[]=[];
       await ctx.route(route,(r:any)=>{
         if(r.request().method()!=='POST')return r.continue();
         calls.push(r.request().postDataJSON());return calls.length===1?r.abort('timedout'):r.continue();
       });
       await Promise.all([p.waitForEvent('requestfailed',(r:any)=>r.method()==='POST'&&r.url().endsWith('/orders')),place(p)]);
       await p.reload();await p.locator('textarea').first().fill('Synthetic address 01');await place(p);
       await p.waitForURL('**/order-confirmed/*');
       expect(calls).toHaveLength(2);expect(calls[1]).toEqual(calls[0]);
       await twice();await cancel(calls[0].id);await twice();
     }finally{await ctx.close()}
   });
   it('R1.1 scopes identity to the authenticated buyer and shop, including concurrent cart retries',async()=>{
     await sync();
     const d=await draft(),copy={...d,id:randomUUID()};
     const both=await Promise.all([call('/orders',d),call('/orders',copy)]);
     const [a,b]=await Promise.all(both.map(r=>r.json()));
     expect(a.id).toBeTruthy();expect(b.id).toBe(a.id);
     expect((await call('/orders',{...d,id:randomUUID(),lines:[{...d.lines[0],qty:'2'}]})).status).toBe(409);
     const denied=await call('/orders',{...d,id:a.id},bob);
     expect(denied.status).toBe(409);expect(await denied.text()).not.toContain(a.id);
     const fresh={...d,id:randomUUID()};
     await send(fresh,bob);
     const other='other-'+mode;
     await host.query('update hybrid.site set paused=false where tenant=$1',[other]);
     // Use the same application clock as readiness for this synthetic heartbeat.
     const beat=new Date(online.now()-1000);
     await host.query("insert into hybrid.progress(tenant,branch,last_ok,peer_paused) values($1,'east',$2,false)",[other,beat]);
     await host.query('update hybrid.catalogue set current_inventory=true,checked=$2,order_peer=true where tenant=$1',[other,beat]);
     const second=await call('/orders',fresh,bob,'1','other');
     expect(second.status,await second.text()).toBe(202);
     const repeated=await call('/orders',{...fresh,id:randomUUID()},bob,'1','other');
     expect((await repeated.json()).id).toBe(fresh.id);
     await twice();
     expect((await stock()).held).toBe(4);
     await cancel(a.id);await cancel(fresh.id,bob);await twice();
     expect((await stock()).held).toBe(2);
     expect((await (await call('/orders',undefined,bob,'1','other')).json()).orders[0].state).toBe('pending');
     proofR('scope',{cart:d.cart,alice:a.id,bob:fresh.id,otherTenantSameOrder:fresh.id});
   });
   for(const first of ['online','till'])it('R1.1 controls the inventory lock queue with '+first+' first',async()=>{
     await product({visible:true,safety:0},extra);await twice();
     const d=await draft('1',extra);await send(d);
     const barrier=await local.connect();
     await barrier.query('BEGIN');
     await barrier.query('SELECT FROM shop_inventory WHERE product_id=$1 FOR UPDATE',[extra]);
     const waitFor=async(n:number)=>{
       for(let i=0;i<125;i++){
         const [r]=await q("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");
         if(r.n>=n)return;
         await new Promise(r=>setTimeout(r,10));
       }
       throw Error('writer did not reach barrier '+n);
     };
     let tick:any,tillSale:any;
     const launch=(who:string)=>{
       if(who==='online')tick=Promise.allSettled([sync()]);
       else tillSale=Promise.allSettled([sale(extra)]);
     };
     try{
       launch(first);await waitFor(1);
       launch(first==='online'?'till':'online');await waitFor(2);
     }finally{await barrier.query('COMMIT');barrier.release()}
     const [result]=await tick,[sold]=await tillSale;
     if(result.status==='rejected')throw result.reason;
     const saved=await row(d.id);
     proofR('controlled race',{first,waiters:2,id:d.id,cart:d.cart,till:sold.status,online:saved.state,stock:await stock(extra)});
     expect(saved.state).toBe(first==='online'?'awaiting':'declined');
     expect(sold.status).toBe(first==='online'?'rejected':'fulfilled');
     if(first==='online'){
       expect((await staff(d.id,'accept')).status).toBe(200);
       expect((await row(d.id)).state).toBe('accepted');
       await twice();await cancel(d.id);await twice();await staff(d.id,'release',3);
     }
     await product({visible:false},extra);await twice();
   });
   const ids=Array.from({length:33},()=>randomUUID());
   const basket=async(n:number)=>{
     const cards=(await read()).products;
     const d={id:randomUUID(),cart:randomUUID(),lines:ids.slice(0,n).map(id=>({id,qty:'1',revision:cards.find((p:any)=>p.id===id).revision}))};
     const bytes=n>32?null:Buffer.byteLength(proof({action:'submit',id:d.id,customer:'Carla',request:{
       body:d,hash:fingerprintOrder(d),warehouse:'main',installation:s.installation,quote:quote(d,cards,online)}}));
     return {d,bytes};
   };
   const books2=async()=>({figures:await figures(S.db,shop),counts:await rowCounts(S.db,shop.tenantId)});
   const log2=(kind:string,x:any)=>console.log('R2 '+proof({mode,kind,...x}));
   const evidence2=async(ids:string[])=>{
     const hostRows=(await host.query(`SELECT id,cart,state,request->'body'->>'replaces' parent,
       request->'quote'->'subtotal' subtotal FROM hybrid.orders WHERE tenant=$1 AND id=ANY($2::uuid[]) ORDER BY created`,[mode,ids])).rows;
     const localRows=await q(`SELECT id,state,request->'body'->>'replaces' parent FROM hybrid.orders WHERE id=ANY($1::uuid[]) ORDER BY created`,ids);
     const events=(await host.query(`SELECT rev,operation,acked FROM hybrid.events WHERE tenant=$1 AND direction='out'
       AND operation=ANY($2::text[]) ORDER BY rev`,[mode,ids.map(x=>'submit-'+x)])).rows;
     const holds=await q('SELECT id,product,quantity,released IS NOT NULL released FROM hybrid.holds WHERE id=ANY($1::uuid[]) ORDER BY id,product',ids);
     return {hostRows,localRows,events,holds};
   };
   // Same scenarios for intake and staff review. Only the original order can supply
   // the revision. Two different view orders must leave a separate basket untouched.
   const revisionScenarios=env.WP5_SUITE==='r1'?['staff']:['intake','staff'];
   for(const stage of revisionScenarios)for(const separate of [false,true])
   it((env.WP5_SUITE==='r1'?'R1.3':'R2.1')+' '+stage+' revised order, '+(separate?'saved cart':'no cart'),async()=>{
     await product({price:190,maximum:3});await twice();
     const before=await figures(S.db,shop),d=await draft('2',sku,[[rice,'1.5']]);
     await send(d,bob);if(stage==='staff')await twice();
     await product({price:202,maximum:3});
     if(stage==='staff')expect((await staff(d.id,'accept')).status).toBe(200);
     await twice();expect((await row(d.id)).state).toBe('changed');
     expect((await row(d.id)).request.quote.subtotal).toBe(65000);
     expect((await stock()).held).toBe(2);expect((await stock(rice)).held).toBe(0);
     const ctx=await phone();
     try{
       const p=await signIn(ctx,bob);
       if(separate)await addItem(p,rice);
       const path='/orders/'+d.id;await visit(p,path);
       const b=await ctx.newPage();await visit(b,path);
       let confirms=0;const writes:any[]=[];
       for(const tab of [p,b])tab.on('dialog',async(dialog:any)=>{
         if(dialog.type()==='confirm'){expect(dialog.message()).toContain('674.00');confirms++}
         await dialog.accept();
       });
       await ctx.route(route,async(r:any)=>{
         if(r.request().method()!=='POST')return r.continue();
         writes.push(r.request().postDataJSON());await r.fetch();return r.abort('failed');
       });
       await Promise.all([p.waitForEvent('requestfailed',(r:any)=>r.method()==='POST'&&r.url().endsWith('/orders')),review(p)]);
       await visit(b,path);await see(b,'Garden milk');
       expect(await b.getByText('Review revised order').count()).toBe(0);
       expect(confirms).toBe(1);expect(writes).toHaveLength(1);
       const child=writes[0];expect(child.replaces).toBe(d.id);
       expect((await call('/orders',{...child,id:randomUUID(),cart:randomUUID()},bob)).status).toBe(409);
       expect((await call('/orders',{...child,id:randomUUID()},alice)).status).toBe(409);
       await twice();expect((await row(child.id)).request.quote.subtotal).toBe(67400);
       expect((await stock()).held).toBe(4);expect((await stock(rice)).held).toBe(1.5);
       await visit(p,'/cart');
       if(separate)await see(p,'Basmati rice');
       else expect(await p.getByText('Basmati rice').count()).toBe(0);
       await shot(p,'revision-'+stage+'-'+separate);
       if(separate){clock=+(await row(child.id)).expires;try{await expire(rules)}finally{clock=undefined}}
       else expect((await staff(child.id,'decline')).status).toBe(200);
       await twice();expect((await row(child.id)).state).toBe(separate?'expired':'declined');
       expect((await stock()).held).toBe(2);expect((await stock(rice)).held).toBe(0);
       expect(await figures(S.db,shop)).toEqual(before);
     }finally{await ctx.close()}
   });
   const padNames=async(extra:number)=>{
     const names=ids.slice(0,32).map((_,i)=>'Pantry item '+(i+1)+'茶'.repeat(371)+(i<extra?'a':''));
     if(extra<0)names[0]=names[0].slice(0,-1)+'a'.repeat(3+extra);
     await q('UPDATE shop_products p SET name=u.label FROM unnest($1::text[],$2::text[]) u(id,label) WHERE p.id=u.id',ids.slice(0,32),names);
     await twice();
   };
   const intentSize=async(body:any)=>{
     const items=(await read()).products;
     return Buffer.byteLength(proof({action:'submit',id:body.id,customer:'Carla',request:{
       body,hash:fingerprintOrder(body),warehouse:'main',installation:s.installation,quote:quote(body,items,online)}}));
   };
   for(const separate of [false,true])it('R2.2 recovers from a linked 413 with '+(separate?'a separate cart':'an empty cart'),async()=>{
     if(!separate){
       const t=shop.tenantId;
       await q(`INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price)
         SELECT $1,x,'Pantry item '||i,'bottle',x,'fresh',190,60 FROM unnest($2::text[]) WITH ORDINALITY u(x,i)`,t,ids);
       await q("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) SELECT $1,'main',unnest($2::text[]),10",t,ids);
       for(const id of ids)await product({maximum:3},id);
     }
     await product({price:190,maximum:3});await product({price:190,maximum:3},ids[0]);await padNames(15);
     const {d,bytes}=await basket(32);
     const before=await books2();
     await send(d,carla);await twice();
     expect((await row(d.id)).state).toBe('awaiting');
     await product({price:191,maximum:3},ids[0]);
     await staff(d.id,'accept');await twice();expect((await row(d.id)).state).toBe('changed');
     const ctx=await phone(),suffix=separate?'saved':'empty';
     const calls:any[]=[],statuses:number[]=[];
     try{
       const p=await signIn(ctx,carla);
       if(separate)await addItem(p,sku);
       const path='/orders/'+d.id;
       await visit(p,path);const other=await ctx.newPage();await visit(other,path);
       for(const tab of [p,other])tab.on('dialog',(dlg:any)=>dlg.accept());
       const submit=async()=>{
         const [res]=await Promise.all([p.waitForResponse((r:any)=>r.request().method()==='POST'&&r.url().endsWith('/orders')),review(p)]);
         calls.push(res.request().postDataJSON());statuses.push(res.status());return res.status();
       };
       expect(await submit()).toBe(413);await see(p,'Order too large');
       let retries=0;
       other.on('request',(r:any)=>{if(r.method()==='POST'&&r.url().endsWith('/orders'))retries++});
       await review(other);await see(other,'Order too large');expect(retries).toBe(0);
       await shot(p,'too-large-'+suffix);
       const checks=await evidence2([d.id,calls[0].id]);
       expect(checks.hostRows).toHaveLength(1);expect(checks.localRows).toHaveLength(1);expect(checks.events).toHaveLength(1);
       expect(checks.holds.filter(h=>h.released)).toHaveLength(32);
       expect(await books2()).toEqual(before);
       const first=await intentSize(calls[0]);
       expect(first).toBeGreaterThan(49152);
       for(const size of [49153,49152]){
         await padNames(size-(network?49104:49103)-50);
         expect(await submit()).toBe(size===49153?413:202);
         expect(await intentSize(calls.at(-1))).toBe(size);
         if(size===49153){await see(p,'Order too large');expect((await evidence2([calls[1].id])).events).toHaveLength(0)}
       }
       await twice();await visit(p,'/cart');
       if(separate)await see(p,'Garden milk');
       const attempts=[{bytes:first}];
       const child=calls[2];
       expect(child.replaces).toBe(d.id);
       const active=await evidence2(calls.map(c=>c.id));
       expect(active.events).toHaveLength(1);expect(active.hostRows).toHaveLength(1);
       expect(active.localRows).toEqual([{id:child.id,state:'awaiting',parent:d.id}]);
       expect(active.holds.filter(h=>!h.released)).toHaveLength(32);
       await cancel(child.id,carla);await cancel(child.id,carla);await twice();
       const ended=await evidence2([child.id]);
       expect(ended.holds.filter(h=>h.released)).toHaveLength(32);
       expect(await books2()).toEqual(before);
       log2('boundary-'+suffix,{statuses,bytes:[attempts[0].bytes,49153,49152],
         rejectedId:calls[1].id,rejectedCart:calls[1].cart,hosted:active.hostRows,events:active.events,local:active.localRows,
         reserved:active.holds.length,released:ended.holds.length,balancesUnchanged:true,unchanged:before});
     }finally{await ctx.close()}
   });
   it('R1.2 handles 20, 24 and 32 UUID grocery lines and rejects a 33rd',async()=>{
     const t=shop.tenantId;
     await q(`INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price)
       SELECT $1,x,'Pantry item '||i,'bottle',x,'fresh',190,60 FROM unnest($2::text[]) WITH ORDINALITY u(x,i)`,t,ids);
     await q("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) SELECT $1,'main',unnest($2::text[]),10",t,ids);
     for(const id of ids)await product({maximum:3},id);
     await twice();
     const statuses=[];
     for(const n of [20,24,32,33]){
       const {d,bytes}=await basket(n);
       const r=await call('/orders',d,carla);
       proofR('basket',{n,bytes,requestBytes:Buffer.byteLength(proof(d)),http:r.status,id:d.id,cart:d.cart,response:await r.json()});
       statuses.push(r.status);
       if(r.ok){await twice();expect((await row(d.id)).state).toBe('awaiting');await cancel(d.id,carla);await twice()}
       else expect(await row(d.id)).toBeUndefined();
     }
     expect(statuses).toEqual([202,202,202,422]);
   });
   it('R1.2 sizes UTF-8 event packets, withholds old-peer delivery and replays a lost large response',async()=>{
     const adjust=async(bytes:number)=>{
       const target=bytes-(await basket(32)).bytes!+ids.slice(0,32).reduce((n,_,i)=>n+Buffer.byteLength('Pantry item '+(i+1)),0);
       const names=ids.slice(0,32).map((_,i)=>{
         const count=Math.floor(target/32)+Number(i<target%32);
         return '茶'.repeat(Math.floor(count/3))+'a'.repeat(count%3);
       });
       await q('UPDATE shop_products p SET name=u.label FROM unnest($1::text[],$2::text[]) u(id,label) WHERE p.id=u.id',ids.slice(0,32),names);
       await twice();
     };
     const reset=async()=>{
       await q("UPDATE shop_products p SET name='Pantry item '||i FROM unnest($1::text[]) WITH ORDINALITY u(id,i) WHERE p.id=u.id",ids);
       await twice();
     };
     await q("UPDATE shop_products SET name='چاول کا تھیلا' WHERE id=$1",ids[0]);await twice();
     const mixed=await draft('1',ids[0],[[rice,'1.5'],['deal-duo','1']]);
     await send(mixed,carla);await twice();
     const order=await row(mixed.id);
     expect(order.request.quote.items[0].name).toBe('چاول کا تھیلا');
     expect(order.request.quote.allocation).toHaveLength(3);
     await cancel(mixed.id,carla);await twice();await reset();
     const parser=await call('/orders',{...mixed,padding:'x'.repeat(32768)},carla);
     expect(parser.status).toBe(413);
     await adjust(maxIntentBytes+1);
     const over=await basket(32);expect(over.bytes).toBe(maxIntentBytes+1);
     expect((await call('/orders',over.d,carla)).status).toBe(413);
     expect((await host.query('select from hybrid.orders where id=$1',[over.d.id])).rowCount).toBe(0);
     expect(await row(over.d.id)).toBeUndefined();
     await reset();await adjust(maxIntentBytes);
     const exact=await basket(32);expect(exact.bytes).toBe(maxIntentBytes);
     const batch=Array.from({length:16},()=>({...exact.d,id:randomUUID(),cart:randomUUID()}));
     for(const item of batch)await send(item,carla);
     const original=remote.send.bind(remote),sizes:number[]=[],packets:number[]=[];
     let old=true,drop=true;
     remote.send=async(op:string,data:any,signal:any)=>{
       if(old&&data.body?.packet)delete data.body.intentBytes;
       const reply=await original(op,data,signal);
       if(reply.packet){
         const n=reply.packet.events.length;
         sizes.push(Buffer.byteLength(proof(reply)));packets.push(n);
         if(old)expect(n).toBe(0);
         else if(drop){drop=false;throw Error('reply lost after commit')}
       }
       return reply;
     };
     try{
       await sync([1]);expect((await read()).ordering).toBe(false);
       old=false;await expect(bridge([1]).once()).rejects.toThrow(/reply lost/);
       for(let i=0;i<12&&!(await row(batch[15].id));i++)await sync(i%2?[1]:[2]);
       await twice();
     }finally{remote.send=original}
     const many=await q('select state,count(*)::int n from hybrid.orders where id=any($1::uuid[]) group by state order by state',batch.map(x=>x.id));
     expect(many).toEqual([{state:'awaiting',n:9},{state:'declined',n:7}]);
     expect(Math.max(...sizes)).toBeLessThan(256*1024);
     expect(Math.max(...packets)).toBeLessThan(16);
     for(const d of batch)await cancel(d.id,carla);
     await twice();
     const held=await q('select from hybrid.holds where id=any($1::uuid[]) and released is null',batch.map(x=>x.id));
     expect(held).toHaveLength(0);
     proofR('wire',{limit:maxIntentBytes,over:over.bytes,parser:parser.status,exact:exact.bytes,packets,sizes,many,remaining:held.length});
     await reset();
   });
   // Ordinary refused baskets, editable retries, account changes and restart are covered
   // by the orders suite with the actual service worker and the Option B profile checks.
   it('R1.3 shows the actual changed, declined and expired orders in staff Order Center',async()=>{
     const ctx=await phone();
     if(network)await ctx.setExtraHTTPHeaders({'x-myshop-device-id':headers['x-myshop-device-id']});
     const pos=await ctx.newPage();await pos.setViewportSize({width:1500,height:1050});
     await pos.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch);
     await pos.fill('#login-username','owner-'+shop.tenantId);await pos.fill('#login-password',PASSWORD);
     await pos.press('#login-password','Enter');
     await pos.getByText('Order Center',{exact:true}).first().click();
     await see(pos,'Customer must reconfirm');await see(pos,'Expired');await see(pos,'Declined');
     await shot(pos,'staff');await ctx.close();
   });
 }else if(env.WP5_SUITE==='delivery'){
   const rider='driver-'+mode;
   const assign=async(id:string,action:string,details:any,h=headers)=>fetch(base+'/api/shop/hybrid-orders/'+id,{
     method:'POST',headers:h,body:proof({action,...details})});
   const current=async(id:string)=>(await q('SELECT * FROM hybrid.dispatch WHERE id=$1',id))[0];
   const claim=async(id:string,body:any,key=carla)=>call('/dispatch/'+id,body,key);
   const balances=async()=>({
     stock:await stock(),
     custody:(await q("SELECT coalesce(sum(quantity),0) units FROM hybrid.custody JOIN hybrid.dispatch USING(tenant,branch,id) WHERE stage IN ('transit','failed')"))[0].units,
     sales:await q("SELECT id,sale_number,grand_total,tax_total,points_earned,total_paid FROM shop_sales WHERE payment_method='Hybrid COD' ORDER BY created_at"),
     books:await q("SELECT a.code,sum(l.debit-l.credit) value FROM ledger_entries l JOIN accounts a ON a.id=l.account_id JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.source_module='Hybrid' GROUP BY a.code ORDER BY a.code"),
     drawer:(await S.shifts.getShiftStats(shop.tenantId,(await S.shifts.getCurrentShift(shop.tenantId,shop.owner,till)).id)).expectedCash
   });
   if(env.WP5_EXAMPLE==='610')it('checks native Cloud settlement in another mapped shop',async()=>{
     const completed=await createRequire(import.meta.url)('./nativeSettlement.cjs')(origin,identity.native);
     if(env.UNIFIED_CLOUD_BROWSER==='1'){
       const {chromium}=createRequire(import.meta.url)('playwright');
       const browser=await chromium.launch({executablePath:env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
       const shop=identity.native,slug=shop.shopSlug;
       const folder=resolve('../docs');mkdirSync(folder,{recursive:true});
       try{
         for(const client of ['customer','rider','pos',...(env.R5_CLOUD?['executive']:[])]){
           const role=client==='executive'?'pos':client;
           const app=express(),dist=resolve('../'+(role==='customer'?'mobile':role==='pos'?'client':'rider')+'/dist');
           app.use(express.static(dist));app.use((_req,res)=>res.sendFile(join(dist,'index.html')));
           const [http,site]=await listen(app);
           const ctx=await browser.newContext({viewport:{width:role==='pos'?1450:410,height:900},serviceWorkers:'block'});
           try{
             const page=await ctx.newPage();page.setDefaultTimeout(30000);
             const native:string[]=[];let hybridWrites=0;
             await page.route('**/*',async(r:any)=>{
               const u=new URL(r.request().url());
               // The packaged Cloud client may derive a portless API from its hostname.
               // Intercept it here. Only the private, ephemeral origin below receives API requests.
               if(u.origin!==site&&u.origin!=='https://api.example.test'&&u.origin!=='http://127.0.0.1')return r.abort();
               if(!u.pathname.startsWith('/api/'))return u.origin===site?r.continue():r.abort();
               if(u.pathname.startsWith('/api/store/')){if(r.request().method()==='POST')hybridWrites++;return r.abort()}
               const cors={'access-control-allow-origin':site,'access-control-allow-credentials':'true','access-control-allow-headers':r.request().headers()['access-control-request-headers']||'*','access-control-allow-methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS'};
               if(r.request().method()==='OPTIONS')return r.fulfill({status:204,headers:cors});
               if(u.pathname.includes('stream')||u.pathname.includes('events'))return r.abort();
               try{
                 const data=await r.fetch({url:origin+u.pathname+u.search,maxRedirects:0});
                 if(data.ok())native.push(u.pathname);
                 await r.fulfill({response:data,headers:{...data.headers(),...cors}});
               }catch{await r.abort().catch(()=>{})}
             });
             if(role==='customer'){
               await page.goto(site+'/'+slug+'/login');
               const skip=page.getByText('Skip for now',{exact:true});
               if(await skip.isVisible())await skip.click();
               await page.fill('input[type=tel]',shop.customer.phone);
               await page.fill('input[type=password]',shop.customer.password);
               await page.click('button.btn-primary');await page.waitForURL((u:URL)=>!u.pathname.endsWith('/login'));
               await page.goto(site+'/'+slug+'/orders/'+completed.id);
               await expect.poll(()=>native.includes('/api/mobile/orders/'+completed.id),{timeout:9000}).toBe(true);
               await page.getByText(/Delivered/i).first().waitFor();
             }else if(role==='rider'){
               await page.goto(site+'/login');await page.fill('input[placeholder="e.g. mystore"]',slug);
               await page.fill('input[type=tel]',shop.rider.phone);await page.fill('input[type=password]',shop.rider.password);
               await page.click('button[type=submit]');await page.waitForURL((u:URL)=>!u.pathname.endsWith('/login'));
               await page.goto(site+'/queue');await page.getByText('Done',{exact:true}).first().click();
               await expect.poll(()=>native.includes('/api/rider/orders'),{timeout:9000}).toBe(true);
               await page.getByText(completed.number,{exact:false}).first().waitFor();
             }else{
               await page.goto(site+'/login');await page.getByLabel('Shop code').fill(slug);
               await page.getByLabel('Username').fill(client==='executive'?'executive':shop.username);await page.getByLabel('Password',{exact:true}).fill(shop.password);
               await page.getByRole('button',{name:'Sign In'}).click();
               await page.getByText('Order Center',{exact:true}).first().click();
               await expect.poll(()=>native.some(p=>p.includes('/shop/order-center/')),{timeout:9000}).toBe(true);
               await page.getByText(completed.number,{exact:false}).first().waitFor();
             }
             if(role==='pos'&&env.R5_CLOUD)await createRequire(import.meta.url)('./round5-ui.cjs')({page,mode,kind:client==='executive'?'executive':'restricted',dir:env.R5_CLOUD});
             expect(hybridWrites).toBe(0);
             await page.screenshot({path:join(folder,mode+'-native-'+role+'.png')});
             console.log('PASS native Cloud browser',role,mode);
           }finally{await ctx.close();http.close()}
         }
       }finally{await browser.close()}
     }
   });
   if(env.WP5_CONTINUOUS==='1')it('Round 2 continuous cash only, two sessions, real receipt route and fresh ledgers',async()=>{
     const tenant=shop.tenantId;
     online.contact=async()=>({name:'Synthetic Customer A',phone:'03000000000',riders:[{id:rider,name:'Synthetic Rider A'}]});
     const {accountNet}=await import('../services/corrections/test/kit.js');
     const net=(code:string)=>accountNet(S.db,tenant,code);
     await q('UPDATE shop_bank_accounts SET balance=0 WHERE tenant_id=$1 AND id=$2',tenant,shop.cashId);
     await q("INSERT INTO categories(id,tenant_id,type,name) VALUES('fresh',$1,'product','Pantry')",tenant);
     const rows=[[sku,'Garden milk','bottle',12,60,180],[tea,'Breakfast tea','box',10,130,250],[extra,'Last pack','pcs',1,45,90]] as const;
     for(const [id,name,unit,,cost,price] of rows){
       await q("INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price) VALUES($1,$2,$3,$4,$2,'fresh',$5,$6)",tenant,id,name,unit,price,cost);
     }
     await purchase(S.procurement,shop,rows.map(([productId,,,qty,cost])=>({productId,qty,cost,expiry:'2030-12-31'})));
     await update({action:'warehouse',warehouse:shop.warehouseId,safety:0});
     await update({action:'category',id:'fresh',enabled:true});
     await product({maximum:3,price:180});await product({price:250},tea);
     for(const [code,type] of [['41001','Income'],['21104','Liability'],['51001','Expense'],['11301','Asset'],['11180','Asset'],['11181','Asset']])
       await q("INSERT INTO accounts(tenant_id,code,name,type) SELECT $1,$2,$2,$3 WHERE NOT EXISTS (SELECT FROM accounts WHERE tenant_id=$1 AND code=$2)",tenant,code,type);
     await q("INSERT INTO hybrid.posting SELECT $1,$2,(now() at time zone 'Asia/Karachi')::date,'synthetic',false",mode,s.branch);
     await twice();
     const days=(await import('../services/dayService.js')).getDayService();
     const actor={id:shop.owner,role:'admin'};
     const first=network?(await S.shifts.getCurrentShift(tenant,shop.cashier,till)).id:
       (await days.open(tenant,actor,{openingCash:0})).day!.id;
     let shift=first;
     const drawer=async()=>Number((await S.shifts.getShiftStats(tenant,shift)).expectedCash);
     let previous:{id:string,assignment:string,prior:number}|undefined;
     const flow=async(n:number,m:number,parts:number[])=>{
       const order=await draft(String(n),sku,m?[[tea,String(m)]]:[]),{id}=order,assignment=randomUUID();
       await send(order);await twice();
       expect((await staff(id,'accept',1,cash)).status).toBe(200);
       expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);await twice();
       expect((await claim(id,{action:'authorize',assignment,event:randomUUID()})).status).toBe(200);await twice();
       expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);await twice();
       if(!parts.length){
         expect((await claim(id,{assignment,event:randomUUID(),action:'failed',reason:'unavailable',collected:0,occurred:Date.now()})).status).toBe(200);
         await twice();
         const [l]=await q('SELECT lot FROM hybrid.custody WHERE id=$1',id);
         expect((await assign(id,'inspect',{assignment,lots:{[l.lot]:'sellable'},confirmed:true},cash)).status).toBe(200);
         await twice();return;
       }
       const pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
       const collected=parts.reduce((a,b)=>a+b)*100;
       const report={assignment,event:randomUUID(),action:'delivered',occurred:Date.now(),pin,collected};
       expect((await claim(id,report)).status).toBe(200);await twice();
       let prior=0;
       for(const part of parts){
         const receipt={assignment,receipt:randomUUID(),amount:part*100,prior};
         const start=await drawer();
         expect((await assign(id,'cash',receipt,cash)).status).toBe(200);
         expect((await assign(id,'cash',receipt,cash)).status).toBe(409);
         await twice();prior+=receipt.amount;
         expect(await drawer()).toBe(start+part);
         expect(await net('11180')).toBe((collected-prior)/100);
         console.log('PASS continuous',mode,'received',part,'drawer',start+part,'custody',(collected-prior)/100);
       }
       previous={id,assignment,prior};
     };
     await flow(2,1,[200,410]);await flow(1,0,[]);await flow(3,2,[500,540]);
     const codes=['11101','11180','11181','41001','51001','11301','21101'];
     const check=async(values:number[])=>{for(const [i,code] of codes.entries())expect(await net(code),code).toBe(values[i])};
     await check([1650,0,0,-1650,690,1375,-2065]);
     const closeSession=async(n:number)=>{
       if(network)await S.shifts.closeShift(tenant,shift,{closingCashActual:n});
       else await days.close(tenant,actor,{dayId:shift,countedCash:n});
       const [row]=await q('SELECT opening_time,closing_time,z_snapshot::jsonb z FROM cashier_shifts WHERE id=$1',shift);
       expect(+row.z.closing.actual).toBe(n);
       expect(+row.z.stats.riderCashReceived).toBe(n===1650?1650:1000);
       expect(+row.z.stats.riderReceiptCount).toBe(n===1650?4:2);
       if(!network){
         const scope=row.z.stats.salesScope;
         expect(scope).toMatchObject({total:n===1650?1650:1470,count:2,units:n===1650?8:7});
         if(env.R2_CONTINUOUS){
           (await import('node:fs')).writeFileSync(env.R2_CONTINUOUS+'-'+n+'.json',proof({
             openedAt:row.opening_time,closedAt:row.closing_time,actual:n,
             stats:{...row.z.stats,salesScope:{...scope,ids:[]}},closing:row.z.closing
           }));
         }
       }
     };
     await closeSession(1650);
     const frozen=async()=>(await q('SELECT z_snapshot::text z FROM cashier_shifts WHERE id=$1',first))[0].z;
     const original=await frozen();
     shift=network?(await S.shifts.startShift(tenant,shop.cashier,till,1650)).id:
       (await days.open(tenant,actor,{openingCash:1650})).day!.id;
     if(!previous)throw Error('missing prior order');
     const old=previous;
     const over={assignment:old.assignment,amount:100,prior:old.prior,receipt:randomUUID()};
     const checkpoint=async()=>({
       receipts:await q('SELECT receipt,amount,actor FROM hybrid.receipts WHERE tenant_id=$1 ORDER BY receipt',tenant),
       entries:await q('SELECT count(*) n FROM journal_entries WHERE tenant_id=$1',tenant),
       drawer:await drawer(),custody:await net('11180'),frozen:await frozen()
     });
     const unchanged=await checkpoint();
     const denied=(await assign(old.id,'cash',over,{...headers,...deniedReceipt})).status;
     expect(denied).toBe(403);
     expect((await assign(old.id,'cash',over,cash)).status).toBe(409);
     expect(await checkpoint()).toEqual(unchanged);
     console.log('R9 rollover excess refused',mode,denied,409,unchanged.receipts.length,unchanged.custody,unchanged.drawer);
     await flow(3,2,[600,400]);
     await sellLines(S.shop,shop,[[sku,1,180],[tea,1,250]],{terminalId:till,branchId:branch,shiftId:shift,pay:[{method:'Cash',amount:500,bankAccountId:shop.cashId}]});
     await check([3080,0,40,-3120,1320,745,-2065]);
     expect(await drawer()).toBe(3080);
     expect((await stock()).physical).toBe(3);expect((await stock(tea)).physical).toBe(4);expect((await stock(extra)).physical).toBe(1);
     expect(await q('SELECT count(*)::int n,sum(amount)::int cents FROM hybrid.receipts WHERE tenant_id=$1',tenant)).toEqual([{n:6,cents:265000}]);
     expect(await q('SELECT count(*)::int n,sum(grand_total)::int total FROM shop_sales WHERE tenant_id=$1',tenant)).toEqual([{n:4,total:3120}]);
     expect(Number((await q('SELECT balance FROM shop_bank_accounts WHERE id=$1',shop.cashId))[0].balance)).toBe(3080);
     if(env.R5_OPEN)await q("UPDATE shop_products SET reorder_point=10 WHERE tenant_id=$1",tenant);
     if(env.R5_OPEN)await createRequire(import.meta.url)('./round5-ui.cjs')({mode,base,branch,tenant,login:PASSWORD,device:headers['x-myshop-device-id'],dir:env.R5_OPEN,kind:'open'});
     if(env.R5_OPEN)await resumeFixtureAdmin();
     await closeSession(3080);
     const {runReportDataQuery,resultToCsv}=posReports;
     const [{day}]=await q("SELECT to_char(now() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') AS day");
     const report=(category:string,slug:string,hybridBuyer=true)=>runReportDataQuery(category,slug,{
       tenantId:tenant,dateFrom:day,dateTo:day,limit:500,offset:0,hybridBuyer});
     const movements=await S.shop.getInventoryMovements(tenant);
     expect.soft(movements).toHaveLength(13);
     for(const [type,n] of [['Purchase',3],['Hybrid pickup',7],['Hybrid return',1],['Sale',2]]){
       const rows=movements.filter((m:any)=>m.type===type && m.business_ref && m.reference_id);
       expect.soft(rows.length,String(type)).toBe(n);
     }
     const events=await report('cash_shift','delivery-activity');
     const riderTotals=await report('cash_shift','rider-activity');
     expect(events.rows.filter(r=>r[3]==='Pickup')).toHaveLength(4);
     expect(events.rows.filter(r=>r[3]==='Failed')).toHaveLength(1);
     expect(events.rows.filter(r=>r[3]==='Delivered')).toHaveLength(3);
     expect(events.rows.filter(r=>r[3]==='Handover')).toHaveLength(6);
     expect([1,2,3,4,5,6].map(i=>riderTotals.rows.reduce((n,r)=>n+Number(r[i]),0))).toEqual([4,3,1,2650,2650,40]);
     console.log('PASS R4 delivery and rider activity 4 pickup, 3 delivered, 1 failed, 6 receipts, 2650 handed over, 40 in review');
     const register=await report('sales','receipt-register');
     expect.soft(register.rows).toHaveLength(4);
     expect.soft(register.notes?.[0]).toContain('1,800.00');
     expect.soft(register.rows.reduce((sum,r)=>sum+Number(r[5]),0)).toBe(3120);
     const endpoint=base+'/api/shop/reports/data/sales/receipt-register?from='+day+'&to='+day;
     const registered=await fetch(endpoint,{headers});
     expect.soft(registered.status,'admin receipt read').toBe(200);
     expect.soft((await registered.json()).rows?.length,'HTTP receipts in branch').toBe(4);
     expect.soft((await fetch(endpoint,{headers:cash})).status,'cashier report refused').toBe(403);
     expect.soft(resultToCsv(register)).toContain('Counter,Cash,Completed,430');
     for(const [category,slug] of [['sales','sales-by-customer'],['customers','top-customers']]){
       expect.soft((await report(category,slug)).rows).toEqual([['Synthetic Customer A',3,2690,'Hybrid'],['Walk-in',1,430,'Counter']]);
       expect(resultToCsv(await report(category,slug,false))).not.toContain('Synthetic Customer A');
     }
     expect.soft((await report('customers','customer-purchase-history')).rows.filter(row=>row.includes('Synthetic Customer A'))).toHaveLength(3);
     expect.soft((await report('sales','sales-by-cashier')).rows[0]).toEqual(['Hybrid · Auto-posted',3,2690,'Hybrid']);
     const gl=await q('SELECT a.code,count(*)::int n,sum(l.debit)::int dr,sum(l.credit)::int cr FROM ledger_entries l JOIN accounts a ON a.id=l.account_id WHERE l.tenant_id=$1 AND a.code IN (\'11101\',\'11180\',\'11181\') GROUP BY a.code ORDER BY a.code',tenant);
     expect(gl).toEqual([{code:'11101',n:7,dr:3080,cr:0},{code:'11180',n:9,dr:2650,cr:2650},{code:'11181',n:1,dr:40,cr:0}]);
     console.log('Checked reports',mode,'customer 2690, counter 430, gross profit 1800, controlled identity, register CSV and ledger counts 7/9/1');
     expect(await frozen()).toEqual(original);
     if(env.R4_UI_DIR){
       const url=base+'/api/shop/reports';
       const catalog=await (await fetch(url+'/catalog',{headers})).json();
       for(const slug of ['delivery-activity','rider-activity']){
         expect(catalog.items.find((x:any)=>x.slug===slug)).toBeTruthy();
         const req=url+'/data/cash_shift/'+slug+'?from='+day+'&to='+day;
         expect((await fetch(req,{headers})).status).toBe(200);
         expect((await fetch(req,{headers:cash})).status).toBe(403);
       }
       const inv=await fetch(url+'/data/inventory/inventory-turnover?from='+day+'&to='+day,{headers});
       const turnover=await inv.json();
       console.log('R4 actual branch turnover',mode,inv.status,JSON.stringify(turnover.rows??[]));
       expect.soft(inv.status).toBe(200);
       expect.soft(turnover.rows?.[0]?.slice(0,2)).toEqual([1320,745]);
       const job=await fetch(url+'/exports',{headers,method:'POST',body:JSON.stringify({
         format:'csv',reportCategory:'inventory',reportSlug:'inventory-turnover',from:day,to:day,
         reportWarehouse:randomUUID()})});
       expect.soft(job.status).toBe(202);
       const key=(await job.json()).id;
       expect.soft(await posWorker.processOneReportExportJob()).toBe(true);
       const downloaded=await fetch(url+'/exports/'+key+'/download',{headers});
       expect.soft(downloaded.status).toBe(200);
       const bytes=await downloaded.text();
       expect.soft(bytes).toContain('1320,745,');
       if(downloaded.ok)(await import('node:fs')).writeFileSync(env.R4_UI_DIR+'-'+mode+'-queued.csv',bytes);
       const before=await frozen();
       await createRequire(import.meta.url)('./round4-tour.cjs')({mode,base,branch,tenant,login:PASSWORD,device:headers['x-myshop-device-id'],
         dir:env.R4_UI_DIR,catalog:catalog.items});
       expect(await frozen()).toEqual(before);
       await check([3080,0,40,-3120,1320,745,-2065]);
       console.log('PASS R4 signed-in POS reports',mode,catalog.items.length,'frozen first close and GL unchanged');
     }
     console.log('PASS continuous',mode,'two sessions, failed inspected, four invoices 3120, cost 1320, stock 745, payable 2065, drawer 3080, rider 0, under review 40, first snapshot unchanged');
   });
   // Run on its own fresh Phase 5 delivery fixture, before any other order changes the shelves.
   if(env.WP5_CLOCK==='1')it('qualifies delivery clock limits and one posting per collection',async()=>{
     for(const [code,type] of [['41001','Income'],['21104','Liability'],['51001','Expense'],['11301','Asset'],['11180','Asset'],['11181','Asset']])
       await q("INSERT INTO accounts(tenant_id,code,name,type) SELECT $1,$2,$2,$3 WHERE NOT EXISTS (SELECT FROM accounts WHERE tenant_id=$1 AND code=$2)",shop.tenantId,code,type);
     await q("INSERT INTO hybrid.posting SELECT $1,$2,(now() at time zone 'Asia/Karachi')::date,'synthetic',false",mode,s.branch);
     await S.shifts.startShift(shop.tenantId,shop.owner,till,0);
     await product({maximum:3,price:180});await product({price:250},tea);await twice();
     const order=await draft('3',sku,[[tea,'2']]),{id}=order,assignment=randomUUID();
     await send(order);await twice();
     expect((await staff(id,'accept',1,cash)).status).toBe(200);
     expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);await twice();
     expect((await claim(id,{action:'authorize',assignment,event:randomUUID()})).status).toBe(200);await twice();
     expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);await twice();
     for(const action of ['on-the-way','arrived'])expect((await claim(id,{assignment,action,event:randomUUID()})).status).toBe(200);
     const pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
     const sample=Date.now();
     const sampleFor=async(at:number,lat:number)=>call('/rider/position',{lat,lng:73.01,at},carla);
     expect((await sampleFor(sample,33.70)).status).toBe(200);
     expect((await sampleFor(sample-1,32)).status).toBe(200);
     const position=async()=>call('/customer/position/'+id);
     const location=await (await position()).json();
     expect(location).toMatchObject({rider_latitude:33.70,rider_longitude:73.01});
     expect((await call('/customer/position/'+id,undefined,bob)).ok).toBe(false);
     console.log('R9 joined assignment scoped sample',mode,sample,location.gps_age_ms);
     const received=Date.now();
     const at=(delta:number)=>({assignment,event:randomUUID(),action:'delivered',occurred:received+delta,collected:104000,pin});
     const transmit=async(body:any)=>{
       const clock=vi.spyOn(Date,'now').mockReturnValue(received);
       try{return await claim(id,body)}finally{clock.mockRestore()}
     };
     const pickup=await balances(),picked=(await current(id)).ticket.picked;
     expect(pickup.stock.physical).toBe(9);
     expect((await stock(tea)).physical).toBe(12);
     expect(+pickup.custody).toBe(5);
     const checkHost=async()=> (await host.query('SELECT attempts,proof IS NOT NULL proof,unverified IS NOT NULL pending,pin IS NOT NULL active FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0];
     for(const delta of [501,3600000]){
       const r=await transmit(at(delta));
       expect(r.status).toBe(409);expect(await r.json()).toEqual({clockReview:true});
     }
     const premature=await transmit({...at(0),occurred:picked-1});
     expect(await premature.json()).toEqual({beforePickup:true});
     expect(await checkHost()).toEqual({attempts:0,proof:false,pending:false,active:true});
     expect(await balances()).toEqual(pickup);
     const entries=await host.query("SELECT action FROM hybrid.audit WHERE tenant=$1 AND action LIKE 'dispatch timing %' AND action LIKE $2 ORDER BY at",[mode,'%'+id+'%']);
     const reasons=entries.rows.map((r:any)=>JSON.parse(r.action.slice('dispatch timing '.length)));
     expect(reasons.map((r:any)=>r.kind)).toEqual(['clockReview','clockReview','beforePickup']);
     for(const r of reasons)expect(Object.keys(r).sort()).toEqual(['assignment','delta','event','id','kind','occurred','picked','received']);
     const accepted=at(100);
     const wrong={...accepted,pin:'invalid'};
     expect((await transmit(wrong)).status).toBe(422);
     await twice();
     expect(await checkHost()).toEqual({attempts:1,proof:false,pending:true,active:true});
     expect(await balances()).toEqual(pickup);
     expect((await claim(id,{...accepted,collected:100000})).status).toBe(409);
     for(let i=0;i<2;i++)expect((await claim(id,accepted)).status).toBe(200);
     expect(await checkHost()).toEqual({attempts:1,proof:true,pending:false,active:false});
     expect((await position()).ok).toBe(false);
     console.log('R9 terminal position withheld',mode);
     const sendPacket=remote.send.bind(remote);
     remote.send=async(method:string,data:any,signal:any)=>{
       const reply=await sendPacket(method,data,signal);
       if(reply.packet)throw Error('simulated lost response');
       return reply;
     };
     try{await expect(bridge().once()).rejects.toThrow('simulated lost response')}finally{remote.send=sendPacket}
     expect(await balances()).toEqual(pickup);
     await q('UPDATE hybrid.posting SET closed=true');await twice();
     expect(await balances()).toEqual(pickup);
     expect((await current(id)).proof).toMatchObject({occurred:received+100,received,verified:true});
     await q('UPDATE hybrid.posting SET closed=false');await twice();
     const d=await current(id);
     expect(d.stage).toBe('invoiced');
     expect(d.ticket).toMatchObject({delivered:received+100,received,collected:104000,difference:0});
     expect((await claim(id,accepted)).status).toBe(200);
     expect((await claim(id,at(0))).status).toBe(409);
     await twice();
     const posted=await balances();
     expect(posted.sales).toHaveLength(1);
     expect(posted.sales[0]).toMatchObject({grand_total:'1040.00',total_paid:'1040.00'});
     expect(+posted.drawer).toBe(+pickup.drawer);
     expect(+posted.custody).toBe(0);
     expect(posted.stock).toEqual(pickup.stock);
     expect((await stock(tea)).physical).toBe(12);
     expect(await q("SELECT count(*)::int n,sum(quantity)::float qty FROM shop_inventory_movements WHERE type='Hybrid pickup' AND reference_id=$1",id)).toEqual([{n:2,qty:-5}]);
     const ledger=Object.fromEntries(posted.books.map((b:any)=>[b.code,Number(b.value)]));
     expect(ledger).toMatchObject({'11180':1040,'41001':-1040,'51001':300,'11301':-300});
     expect(await q("SELECT count(*)::int n FROM journal_entries WHERE source_module='Hybrid'")).toEqual([{n:1}]);
     const receipt={assignment,receipt:randomUUID(),amount:104000,prior:0};
     expect((await assign(id,'cash',receipt,cash)).status).toBe(200);
     expect((await assign(id,'cash',receipt,cash)).status).toBe(409);
     await twice();
     expect(await q('SELECT count(*)::int n,sum(amount)::int amount FROM hybrid.receipts WHERE id=$1',id)).toEqual([{n:1,amount:104000}]);
     expect(await q("SELECT count(*)::int n FROM journal_entries WHERE source_module='Hybrid'")).toEqual([{n:2}]);
     const settled=await balances();
     expect(settled.drawer).toBe(pickup.drawer); // handover was to the cashier, not the owner
     const [receiptShift]=await q("SELECT r.shift_id,s.cashier_id FROM hybrid.receipts r JOIN cashier_shifts s ON s.id=r.shift_id WHERE r.id=$1",id);
     expect(receiptShift.cashier_id).toBe(shop.cashier);
     const drawer=await S.shifts.getShiftStats(shop.tenantId,receiptShift.shift_id);
     expect(drawer).toMatchObject({expectedCash:1040,riderCashReceived:1040,cashCollected:0});
     expect(+settled.books.find((b:any)=>b.code==='11180').value).toBe(0);
     await assertBooks(S.db,shop.tenantId);
     console.log('PASS P0',mode,'+100ms, +501ms, +1h, pickup-1ms, OTP retry, lost response, closed day, two movements -5, sale 1040, COGS 300, cash 1040 once, two journals');
   });
   if(env.WP5_CLOCK==='1')it('holds the midnight sale for its own approved business day and posts a shortage once',async()=>{
     const start=await balances(),order=await draft('3',sku,[[tea,'2']]),{id}=order,assignment=randomUUID();
     await send(order);await twice();
     expect((await staff(id,'accept',1,cash)).status).toBe(200);
     expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);await twice();
     expect((await claim(id,{action:'authorize',assignment,event:randomUUID()})).status).toBe(200);await twice();
     expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);await twice();
     const held=await balances(),pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
     const [calendar]=await q("SELECT ((now() at time zone 'Asia/Karachi')::date+1)::text tomorrow");
     const midnight=Date.parse(calendar.tomorrow+'T00:00:00+05:00');
     const received=midnight-250;
     const report={action:'delivered',assignment,event:randomUUID(),pin,occurred:midnight+250,collected:100000};
     const during=async(time:number,fn:()=>Promise<any>)=>{
       const clock=vi.spyOn(Date,'now').mockReturnValue(time);
       try{return await fn()}finally{clock.mockRestore()}
     };
     expect((await during(received,()=>claim(id,report))).status).toBe(200);
     await twice();
     const {postPending}=await import('../hybrid/fulfillment.js');
     await q("INSERT INTO hybrid.posting VALUES($1,$2,$3,'synthetic',false)",mode,s.branch,calendar.tomorrow);
     await during(received,()=>postPending(rules));
     expect(await balances()).toEqual(held);
     await q('UPDATE hybrid.posting SET closed=true WHERE day=$1',calendar.tomorrow);
     await during(midnight+1000,()=>postPending(rules));
     expect(await balances()).toEqual(held);
     await q('UPDATE hybrid.posting SET closed=false WHERE day=$1',calendar.tomorrow);
     for(let i=0;i<2;i++)await during(midnight+1000,()=>postPending(rules));
     const {ticket}=await current(id);
     expect(ticket).toMatchObject({delivered:report.occurred,received,businessDate:calendar.tomorrow,collected:100000,difference:4000});
     const after=await balances();
     expect(after.sales).toHaveLength(start.sales.length+1);
     expect(after.sales.at(-1)).toMatchObject({grand_total:'1040.00',total_paid:'1000.00'});
     expect(+after.books.find((b:any)=>b.code==='11180').value).toBe(1000);
     expect(+after.books.find((b:any)=>b.code==='11181').value).toBe(40);
     expect(after.drawer).toBe(start.drawer);expect(after.stock).toEqual(held.stock);
     expect(await q("SELECT count(*)::int n FROM journal_entries WHERE source_module='Hybrid' AND source_id=$1",ticket.sale)).toEqual([{n:1}]);
     expect(await q('SELECT count(*)::int n FROM hybrid.receipts WHERE id=$1',id)).toEqual([{n:0}]);
     await assertBooks(S.db,shop.tenantId);
     console.log('PASS P0',mode,'midnight +500ms held until approved date, invoice 1040, collection 1000, difference 40, no drawer receipt');
   });
   it('links real customer, counter and rider screens and reconciles a resumed delivery',async()=>{
     for(const [code,type] of [['41001','Income'],['21104','Liability'],['51001','Expense'],['11301','Asset'],['11180','Asset'],['11181','Asset']]){
       await q("INSERT INTO accounts(tenant_id,code,name,type) SELECT $1,$2,$2,$3 WHERE NOT EXISTS (SELECT FROM accounts WHERE tenant_id=$1 AND code=$2)",shop.tenantId,code,type);
     }
     await q("INSERT INTO hybrid.posting SELECT $1,$2,(now() at time zone 'Asia/Karachi')::date,'synthetic',false",mode,s.branch);
     if(!network && env.WP5_EXAMPLE==='610'){
       const opened=await fetch(base+'/api/shop/day/open',{method:'POST',headers:{...headers,'idempotency-key':randomUUID()},body:proof({openingCash:0})});
       expect(opened.status,await opened.text()).toBe(201);
     }else await S.shifts.startShift(shop.tenantId,shop.owner,till,0);
     const example=env.WP5_EXAMPLE==='610',total=example?610:190,afterMilk=example?10:11;
     if(example){await product({maximum:3,price:180});await product({price:250},tea);await twice()}
     const linkedBalance=async()=>Number((await q('SELECT balance FROM shop_bank_accounts WHERE id=$1 AND tenant_id=$2',shop.cashId,shop.tenantId))[0].balance);
     const openingLinked=await linkedBalance();
     const start=await balances();
     expect((await staff('',undefined,1,cash)).status).toBe(200);
     const authorized=rules.authorize;
     try{
       rules.authorize=(await import('../hybrid/runtime.js')).orderOperatorAccess([]);
       expect((await staff('',undefined,1,cash)).status).toBe(403);
       expect((await staff(randomUUID(),'accept',1,cash)).status).toBe(403);
     }finally{rules.authorize=authorized}
     if(identity)identity.active=true;
     let buyerKey='';
     let disconnected=false,dropAck=example,posted='',writes=0;
     let assignedKey='',bad=0;const riderDist=resolve('../rider/dist'),app=express();
     app.use('/api/store',(req,res)=>{res.redirect(307,origin+req.originalUrl)});
     app.use(express.static(riderDist));app.use((_req,res)=>res.sendFile(join(riderDist,'index.html')));
     const [rs,ride]=await listen(app);
     const {chromium}=createRequire(import.meta.url)('playwright');
     browser=await chromium.launch({executablePath:env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
     const page=async(width:number)=>{
       const ctx=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block',
         extraHTTPHeaders:width>500&&network?{'x-myshop-device-id':headers['x-myshop-device-id']}:{}});
       ctx.setDefaultTimeout(16000);
       await ctx.route('**/*',async(r:any)=>{
         const u=new URL(r.request().url());
         if(identity&&u.origin===origin&&u.pathname.startsWith('/api/store/')&&r.request().headers().authorization){
           buyerKey=r.request().headers().authorization.slice(7);
         }
         if(u.origin===origin&&u.pathname==='/api/store/'+mode+'/orders'&&r.request().method()==='POST'){
           writes++;
           if(dropAck){
             const response=await r.fetch();
             expect(response.status()).toBe(202);
             posted=(await response.json()).id;
             dropAck=false;
             return r.abort('failed');
           }
         }
         if(u.origin===ride&&u.pathname.startsWith('/api/store/')){
           if(disconnected)return r.abort('internetdisconnected');

           if(r.request().headers().authorization)assignedKey=r.request().headers().authorization.slice(7);
           if(u.pathname.includes('/dispatch/')&&r.request().method()==='POST'&&r.request().postDataJSON()?.action==='delivered'&&bad===0){
             bad=-1;
             const data=r.request().postDataJSON();
             const result=await r.fetch({url:origin+u.pathname+u.search,postData:{...data,pin:data.pin==='00000000'?'10000000':'00000000'}});
             bad=result.status();
             console.log('JOIN wrong proof',mode,bad);
           }
           const result=await r.fetch({url:origin+u.pathname+u.search});
           return r.fulfill({response:result});
         }
         if(identity&&u.origin===ride&&u.pathname.startsWith('/api/rider/')){
           const result=await r.fetch({url:origin+u.pathname+u.search});
           return r.fulfill({response:result});
         }
         // Identity fixture only. Catalog, order, POS and dispatch operations use real HTTP and PostgreSQL.
         if(!identity&&u.origin===origin&&u.pathname.startsWith('/api/mobile/')){
           if(u.pathname==='/api/mobile/'+mode+'/info')return r.fulfill({json:{shop:{id:shop.tenantId,slug:mode,name:'Synthetic Shop',fulfillment:'hybrid'},settings:{delivery_fee:0}}});
           if(u.pathname.endsWith('/auth/login'))return r.fulfill({json:{token:alice,tenantId:shop.tenantId,customerId:'Alice',name:'Alice',phone:'03000000001'}});
           if(u.pathname.includes('/orders'))throw Error('Native order path');
           return r.fulfill({status:404,json:{error:'Fixture excludes this utility'}});
         }
         if(u.origin===ride&&u.pathname.startsWith('/api/rider/')){
           if(u.pathname.endsWith('/auth/login'))return r.fulfill({json:{token:carla,tenantId:shop.tenantId,shopSlug:mode,riderId:rider,name:'Driver',fulfillment:'hybrid'}});
           if(u.pathname.endsWith('/me'))return r.fulfill({json:{id:rider,name:'Driver',status:'AVAILABLE',phone_number:'03000000002'}});
           if(u.pathname.includes('/orders'))throw Error('Native rider path');
           return r.fulfill({status:404,json:{error:'Fixture excludes this utility'}});
         }
         return [origin,base,ride].includes(u.origin)?r.continue():r.abort();
       });
       return ctx.newPage();
     };
     const a=await page(390),pos=await page(1450),driver=await page(410);
     const shot=async(p:any,label:string)=>p.screenshot({path:resolve(env.JOIN9_DIR!,mode+'-'+label+'.png'),fullPage:true});
     const click=(p:any,t:string)=>p.getByText(t,{exact:true}).first().click();
     try{
       const shopUrl=origin+'/'+mode;
       const visit=async(path:string)=>{
         await a.goto(shopUrl+path);
         await a.waitForTimeout(500);
         if(await a.getByText('Skip for now',{exact:true}).count())await click(a,'Skip for now');
       };
       const errors:string[]=[];
       for(const p of [a,pos,driver])p.on('pageerror',(e:Error)=>{errors.push(e.message);console.log('Page error',e.message.slice(0,130),e.stack?.slice(0,530))});
       await visit('/login');
       await a.fill('input[type=tel]','03000000001');await a.fill('input[type=password]',identity?.customer.password??'1234');
       await a.click('button.btn-primary');await a.waitForURL((url:URL)=>!url.pathname.endsWith('/login'));await shot(a,'customer-home');
       await visit('/products');await shot(a,'products');
       if(example){
         await visit('/offers/deal-duo');
         await a.getByText('Included products').waitFor();
         await a.getByRole('button',{name:/Add offer to cart.*350/}).waitFor();
         await shot(a,'offer');
       }
       const add=async(product:string,qty:number)=>{
         await visit('/products/'+product);
         if(qty===2)await a.getByLabel('Increase quantity').click();
         await shot(a,'product-'+product);await a.locator('.pdp-sticky-bar__cta').click();
         await a.waitForTimeout(450);
       };
       await add(sku,example?2:1);
       if(example)await add(tea,1);
       await visit('/cart');await shot(a,'cart');
       expect(await a.locator('.cart-item .item-image .image-fallback-label').count()).toBe(0);
       expect(await a.locator('.page--cart').innerText()).not.toMatch(/\n0\n/);
       expect(await a.locator('.cart-item .item-details small').first().innerText()).toContain('×');
       await a.getByRole('button',{name:/Proceed to Checkout/i}).click();
       await a.locator('textarea').first().fill('Synthetic address 01');
       await a.evaluate(()=>window.dispatchEvent(new Event('beforeinstallprompt',{cancelable:true})));
       await a.waitForTimeout(2200);
       expect(await a.locator('.pwa-install-banner').count()).toBe(0);
       await shot(a,'checkout');
       expect(await a.locator('.floating-cart-bar').count()).toBe(0);
       expect(await a.getByText(/Self collection|Schedule delivery|unless you schedule above|Easypaisa/i).count()).toBe(0);
       const viewport=a.viewportSize();
       for(const [width,height] of [[360,740],[390,815],[500,760],[1280,880],[390,390]]){
         await a.setViewportSize({width,height});
         const clear=await a.getByRole('button',{name:/Place Order/i}).evaluate((button:HTMLElement)=>{
           button.scrollIntoView({block:'start',behavior:'instant'});
           const box=button.getBoundingClientRect();
           return [3,box.height/2,box.height-3].every(y=>button.contains(document.elementFromPoint(box.x+box.width/2,box.y+y)));
         });
         expect(clear,'Place Order '+width+' x '+height).toBe(true);
       }
       await a.setViewportSize(viewport);
       console.log('PASS cart, immediate checkout and five unobstructed viewports',mode);
       const place=(p:any)=>p.getByRole('button',{name:/Place Order/i}).click();
       if(example){
         const other=await a.context().newPage();
         await other.goto(a.url());
         await other.locator('textarea').first().fill('Synthetic address 01');
         await Promise.all([a.waitForEvent('requestfailed',(r:any)=>r.method()==='POST'&&r.url().endsWith('/orders')),place(a)]);
         expect(posted).toBeTruthy();
         await place(other);
         await other.waitForURL('**/order-confirmed/'+posted);
         await other.close();
         console.log('Recovered lost acknowledgement in second tab',mode,writes);
       }else{
         const [response]=await Promise.all([a.waitForResponse((r:any)=>r.request().method()==='POST'&&r.url().endsWith('/orders')),place(a)]);
         expect(response.status()).toBe(202);
         posted=(await response.json()).id;
       }
       expect(writes).toBe(1);
       const id=posted;
       await twice();
       await visit('/orders/'+id);
       expect((await list(identity?buyerKey:alice)).find((x:any)=>x.id===id).subtotal).toBe(total*100);
       await pos.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch);
       await pos.fill('#login-username','owner-'+shop.tenantId);await pos.fill('#login-password',PASSWORD);
       await pos.press('#login-password','Enter');await click(pos,'Order Center');
       headers.authorization='Bearer '+(await q('SELECT token FROM user_sessions WHERE tenant_id=$1 AND user_id=$2',shop.tenantId,shop.owner))[0].token;
       await pos.getByRole('searchbox').last().fill('Garden milk');
       await pos.locator('[data-queue-id="'+id+'"]').click();
       const panel=pos.locator('[data-order="'+id+'"]');
       await pos.getByText('Timeline',{exact:true}).last().click();
       await pos.getByText('Bill',{exact:true}).last().click();
       await shot(pos,'order-center');
       if(example){
         const op=async(kind:string,body?:unknown,h=cash)=>fetch(base+'/api/shop/hybrid-orders/operations',{method:'POST',headers:h,body:proof({kind,body})});
         expect((await op('settings')).status).toBe(403);
         expect((await op('save',{})).status).toBe(403);
         expect((await op('unlisted')).status).toBe(403);
         const admin={...headers,authorization:'Bearer '+(await q('SELECT token FROM user_sessions WHERE tenant_id=$1 AND user_id=$2',shop.tenantId,shop.owner))[0].token};
         for(const kind of ['fleet','online','today','settings']){
           const result=await op(kind,undefined,admin);
           expect(result.status,kind).toBe(200);
           const body=await result.json();
           if(kind==='settings'){
             expect(body.settings).not.toHaveProperty('twilio_auth_token');
             expect((await op('save',{...body,branding:{...body.branding,slug:'other-shop'}},admin)).status).toBe(409);
             expect((await op('image','bad')).status).toBe(403);
             const staged=await op('image',await image('Brand','#256688'),admin);
             expect(staged.status,'upload').toBe(200);
             const {imageUrl}=await staged.json();
             expect((await fetch(origin+imageUrl)).status).toBe(404);
             expect((await op('preview',imageUrl,admin)).status).toBe(200);
             body.branding.logo_url=imageUrl;
             const saved=await op('save',body,admin);
             expect(saved.status,'save').toBe(200);
             expect((await saved.json()).settings).not.toHaveProperty('twilio_auth_token');
             expect((await fetch(origin+imageUrl)).status).toBe(200);
           }
           if(kind==='fleet')expect(body.riders.length).toBeGreaterThan(0);
         }
         await pos.getByRole('button',{name:/^Riders/}).first().click();
         await pos.getByText('Open deliveries',{exact:true}).first().waitFor();
         await shot(pos,'fleet');await pos.getByRole('button',{name:'Close panel'}).click();
         await pos.getByRole('button',{name:'Live map',exact:true}).first().click();
         await pos.getByText(/Waiting for physical pickup/).waitFor();
         expect(await pos.getByText(/Waiting for physical pickup/).count()).toBe(1);
         expect(await pos.getByText(/Green · Rider GPS/).count()).toBe(0);
         await shot(pos,'map-before-pickup');
         await pos.getByRole('button',{name:'Close panel'}).click();
         await pos.getByRole('button',{name:/^Mobile users/}).first().click();
         await pos.waitForTimeout(900);await shot(pos,'users');
         await pos.getByRole('button',{name:'Close panel'}).click();
         await pos.getByRole('button',{name:'Mobile settings',exact:true}).first().click();
         await pos.getByText('Accept orders from the mobile app',{exact:true}).waitFor();
         await shot(pos,'settings');
         await pos.getByRole('button',{name:'Close panel'}).click();
       }
       await click(panel,'Accept order');
       if(identity)await panel.locator('[name=rider]').selectOption({label:'Synthetic Rider A'});
       else await panel.locator('[name=rider]').fill(rider);
       await click(panel,'Assign rider');await panel.getByText(/assigned/).first().waitFor();await twice();
       expect([401,409]).toContain((await claim(id,{action:'authorize',assignment:(await current(id)).assignment,event:randomUUID()},bob)).status);
       await driver.goto(ride+'/login');
       await driver.fill('input[placeholder="e.g. mystore"]',mode);
       await driver.fill('input[type=tel]',identity?.rider.phone??'03000000002');await driver.fill('input[type=password]',identity?.rider.password??'1234');
       await driver.click('button[type=submit]');
       const accept=async(order:string)=>{
         await driver.locator('.modal-urgent__accept').waitFor();await shot(driver,'new');
         await driver.locator('.modal-urgent__accept').click();
         await driver.locator('.modal-urgent__accept').waitFor({state:'hidden'});
         await driver.goto(ride+'/queue');await driver.getByText(new RegExp(order.slice(0,8),'i')).first().waitFor();
         await shot(driver,'active');
         await driver.goto(ride+'/order/'+order);
         await driver.getByRole('checkbox',{name:/received the goods/}).waitFor();await twice();
       };
       await accept(id);
       if(example){
         expect([401,409]).toContain((await call('/rider/chat/'+id,undefined,bob)).status);
         expect((await call('/customer/chat/'+id,undefined,bob)).status).not.toBe(200);
         await a.getByPlaceholder(/Type a message/).fill('Synthetic gate');
         await a.getByPlaceholder(/Type a message/).press('Enter');
         await a.getByText('Synthetic gate',{exact:true}).waitFor();
         await driver.goto(ride+'/chat/'+id);
         await driver.getByText('Synthetic gate',{exact:true}).waitFor();
         await driver.getByPlaceholder('Message customer and shop…').fill('Confirmed gate');
         await click(driver,'Send');
         await driver.getByText('Confirmed gate',{exact:true}).waitFor();
         await shot(driver,'rider-chat');
         await panel.getByText('Confirmed gate',{exact:true}).waitFor({timeout:18000});
         await panel.getByText('Synthetic gate',{exact:true}).waitFor({timeout:18000});
         await a.getByText('Confirmed gate',{exact:true}).waitFor({timeout:18000});
         const marker='INTERNAL-AUDIT-'+randomUUID();
         const draftText='UNSENT-DRAFT-'+randomUUID();
         const privateAction='UNSUPPORTED-PRIVATE-'+randomUUID();
         const activeAssignment=(await current(id)).assignment;
         await q("INSERT INTO audit_log (tenant_id,entity,entity_id,action,actor_id,actor_name,actor_role,reason,created_at) VALUES($1,'order',$2,'review',$3,'Test Owner','admin',$4,now())",shop.tenantId,id,shop.owner,marker);
         expect((await q("SELECT FROM audit_log WHERE entity_id=$1 AND reason=$2",id,marker)).length).toBe(1);
         const operation=async(kind:string,body:string,assignment=activeAssignment,auth=cash)=>
            fetch(base+'/api/shop/hybrid-orders/operations',{method:'POST',headers:auth,body:proof({kind,body,id,assignment})});
         expect((await operation('private',privateAction)).status).toBe(403);
         expect((await operation('send',privateAction,randomUUID())).status).toBe(403);
         expect((await operation('send',privateAction,activeAssignment,{...cash,authorization:'Bearer '+buyerKey})).ok).toBe(false);
         await panel.getByText('Shared chat · Customer, assigned rider and shop staff see every message',{exact:true}).waitFor();
         await panel.getByPlaceholder('Message customer and rider…').fill(draftText);
         const publicReads=async()=>{
           const result:any[]=[];
           for(const path of ['/customer/chat/'+id,'/customer/threads','/orders']){
             const res=await call(path,undefined,buyerKey,'2');expect(res.status,path).toBe(200);
             expect(res.headers.get('cache-control')).toContain('no-store');
             const data=await res.json();
             for(const hidden of [marker,draftText,privateAction])expect(proof(data)).not.toContain(hidden);
             result.push(data);
           }
           return result;
         };
         const otherLogin=async(slug:string,user:any)=>{
           const response=await fetch(origin+'/api/mobile/auth/login',{method:'POST',headers:{'x-shop-slug':slug,'content-type':'application/json'},
             body:proof({phone:'+92'+user.phone.slice(1),password:user.password,shopSlug:slug})});
           expect(response.status).toBe(200);
           const key=(await response.json()).token;expect(key).toBeTruthy();return key;
         };
         const unrelated=await otherLogin(mode,identity.other);
         const foreign=await otherLogin(identity.native.shopSlug,identity.native.customer);
         const budget=(path:string,key:string,body?:object,slug=mode)=>fetch(origin+'/api/mobile/budgets'+path,{
           method:body?'POST':'GET',headers:{'x-shop-slug':slug,authorization:'Bearer '+key,'content-type':'application/json'},
           body:body?proof(body):undefined});
         const savePlan=(n:number,type:string,productId=tea,extra={})=>budget('',buyerKey,{month:12,year:2026,type,...extra,
           items:[{productId:sku,plannedQuantity:10},{productId,plannedQuantity:n}]});
         const firstPlan=await savePlan(5,'Fixed');
         expect(firstPlan.status).toBe(201);
         const plan=await firstPlan.json();
         expect(plan.total_budget_amount).toBe(2700);
         const planPath='/'+plan.id;
         const firstRead=await budget(planPath,buyerKey);
         expect(firstRead.status,'mapped budget detail').toBe(200);
         const fixedPlan=await firstRead.json();
         expect(fixedPlan.budget_type).toBe('Fixed');
         expect(fixedPlan.items.map((i:any)=>i.product_name).sort()).toEqual(['Breakfast tea','Garden milk']);
         expect((await budget(planPath,unrelated)).status).toBe(403);
         expect((await budget(planPath,foreign,undefined,identity.native.shopSlug)).status).toBe(404);
         expect((await savePlan(6,'Flexible')).status).toBe(400);
         expect((await savePlan(6,'Flexible',tea,{revision:fixedPlan.revision})).status).toBe(400);
         expect((await savePlan(6,'Fixed',tea,{revision:fixedPlan.revision})).status).toBe(400);
         const over=await (await savePlan(6,'Fixed',tea,{revision:fixedPlan.revision,saveOverTarget:true})).json();
         expect(over).toMatchObject({id:plan.id,planned:2880,total_budget_amount:2700});
         expect((await savePlan(5,'Fixed',tea,{revision:fixedPlan.revision})).status).toBe(400);
         const revised=await (await savePlan(6,'Fixed',tea,{revision:over.revision,saveOverTarget:true,confirmation:{previous:2700,next:0,action:'revise'}})).json()
         expect(revised.total_budget_amount).toBe(0)
         expect((await (await savePlan(6,'Flexible',tea,{revision:revised.revision,confirmation:{previous:0,next:2880,action:'switch'}})).json()).id).toBe(plan.id);
         console.log('P04 fixed over target, stale refusal, zero, switch',mode,over.total_budget_amount,over.planned,revised.total_budget_amount)
         expect((await savePlan(1,'Fixed',rice)).status).toBe(400);
         const reloaded=await (await budget(planPath,buyerKey)).json();
         expect(reloaded.budget_type).toBe('Flexible');
         expect(Number(reloaded.total_budget_amount)).toBe(2880);
         expect(reloaded.items).toHaveLength(2);
         const january=(n:number,type:string,extra={})=>budget('',buyerKey,{month:1,year:2027,type,...extra,
           items:[{productId:sku,plannedQuantity:10},{productId:tea,plannedQuantity:n}]});
         const jan=await january(5,'Flexible');
         expect(jan.status).toBe(201);
         const nextPlan=await jan.json();
         expect(nextPlan.id).not.toBe(plan.id);
         expect((await (await january(6,'Fixed',{revision:nextPlan.revision,confirmation:{previous:2700,next:2880,action:'switch'}})).json()).id).toBe(nextPlan.id);
         const readJanuary=await (await budget('/'+nextPlan.id,buyerKey)).json();
         expect(readJanuary.budget_type).toBe('Fixed');
         expect(Number(readJanuary.total_budget_amount)).toBe(2880);
         if(env.R9_BUDGET){
         // New service-worker-free profile with a real login. Read both saved plans in reverse order.
         const fresh=await page(392)
         const ownerKey=buyerKey
         try{
           await fresh.goto(shopUrl+'/login')
           await fresh.fill('input[type=tel]','03000000001')
           await fresh.fill('input[type=password]',identity.customer.password)
           await fresh.click('button.btn-primary')
           await fresh.waitForURL((url:URL)=>!url.pathname.endsWith('/login'))
           for(const [label,expected] of [['january',readJanuary],['december',reloaded]] as const){
             const response=fresh.waitForResponse((r:any)=>new URL(r.url()).pathname.endsWith('/budgets/'+expected.id)&&r.request().method()==='GET')
             await fresh.goto(shopUrl+'/budget/'+expected.id)
             const result=await response
             expect(result.status()).toBe(200)
             const stored=await result.json()
             const normalized=(val:any)=>({...val,items:[...val.items].sort((a,b)=>a.product_name.localeCompare(b.product_name))})
             expect(normalized(stored)).toEqual(normalized(expected))
             await fresh.getByText(stored.budget_type,{exact:true}).first().waitFor()
             for(const row of stored.items){
               await fresh.getByText(row.product_name,{exact:true}).first().waitFor()
               await fresh.getByText('('+Number(row.planned_quantity)+' qty)',{exact:false}).first().waitFor()
             }
             expect((await fresh.locator('body').innerText()).replaceAll(',','')).toContain('2880')
             const data={label,mode,role:'buyer',status:result.status(),allFieldsMatched:true,type:stored.budget_type,total:Number(stored.total_budget_amount),lines:stored.items.map((x:any)=>[x.product_name,Number(x.planned_quantity),Number(x.planned_total)])}
             createRequire(import.meta.url)('node:fs').appendFileSync(resolve(env.R9_BUDGET!,mode+'-budget.jsonl'),JSON.stringify(data)+'\n')
             await shot(fresh,'budget-'+label)
           }
         }finally{await fresh.context().close();buyerKey=ownerKey}


         }
         expect((await (await budget(planPath,buyerKey)).json()).budget_type).toBe('Flexible');
         expect((await call('/customer/threads',undefined,unrelated)).status).toBe(200);
         expect((await (await call('/customer/threads',undefined,unrelated)).json()).threads).toEqual([]);
         expect(await list(unrelated)).toEqual([]);
         for(const token of [unrelated,foreign]){
           expect([401,403,409]).toContain((await call('/customer/chat/'+id,undefined,token)).status);
           expect([401,403,409]).toContain((await call('/customer/chat/'+id,{body:privateAction},token)).status);
         }
         console.log('PASS authenticated second buyer and other tenant cannot read or write the active chat',mode);
         const [beforeStaff]=await publicReads();
         expect(beforeStaff.messages.map((m:any)=>m.sender_role)).toEqual(['customer','rider']);
         expect((await call('/customer/chat/'+id,{body:privateAction},bob)).ok).toBe(false);
         expect((await call('/rider/chat/'+id,{body:privateAction},buyerKey)).ok).toBe(false);
         await panel.getByPlaceholder('Message customer and rider…').fill('Staff confirmed');
         await panel.getByPlaceholder('Message customer and rider…').press('Enter');
         await driver.getByText('Staff confirmed',{exact:true}).waitFor({timeout:15000});
         await shot(pos,'staff-chat');
         await driver.goto(ride+'/order/'+id);
         await driver.getByRole('checkbox',{name:/received the goods/}).waitFor();
         await a.getByText('Staff confirmed',{exact:true}).waitFor({timeout:20000});
         console.log('R9 shared chat six deliveries',mode,'customer to rider and POS, rider to POS and customer, POS to rider and customer');
         const [shared,threads,orderList]=await publicReads();
         expect(shared.messages.map((m:any)=>[m.sender_role,m.body])).toEqual([['customer','Synthetic gate'],['rider','Confirmed gate'],['shop','Staff confirmed']]);
         expect(threads.threads.find((x:any)=>x.order_id===id).last_message).toBe('Staff confirmed');
         expect(proof(orderList)).not.toContain('Staff confirmed');
         expect(proof(orderList)).not.toContain('"chat":');
         expect((await a.locator('body').innerText())).not.toContain(draftText);
         expect((await a.locator('body').innerText())).not.toContain(marker);
         console.log('PASS shared thread customer, rider, shop; audit and draft excluded; invalid actors, assignment and private command denied',mode);
         await a.getByText('Staff confirmed',{exact:true}).evaluate((e:any)=>e.scrollIntoView({block:'center'})); await shot(a,'chat');
       }
       // A second, already signed-in POS screen must follow commits without a reload.
       const observer=await pos.context().newPage();
       const changes:string[]=[];
       observer.on('response',(r:any)=>{if(r.url().includes('/inventory/skus'))changes.push(r.url())});
       await observer.addInitScript(()=>{
         localStorage.setItem('myshop.inventory.stockView','list');
         (window as any).eventsSeen=[];
         addEventListener('shop:realtime',(e:any)=>(window as any).eventsSeen.push(e.detail.type));
       });
       await observer.goto(base+'/inventory?org_id='+shop.tenantId+'&branch_id='+branch);
       const milk=observer.locator('[data-testid=stock-list] tbody tr').filter({hasText:'Garden milk'}).first();
       const checkShelf=async(label:string)=>{
         const {physical}=await stock();
         try{
           await milk.getByText(new RegExp('^'+physical+' (in stock|left)$')).waitFor({timeout:9000});
           console.log('Shelf',mode,label,physical,await observer.evaluate(()=>(window as any).eventsSeen),changes.length);
           await shot(observer,'stock-'+label);
         }catch(e){
           console.log('Stock observer',mode,label,physical,await observer.evaluate(()=>(window as any).eventsSeen),changes.length,(await observer.locator('body').innerText()).slice(-680));
           throw e;
         }
       };
       await checkShelf('reserved');
       const register=await pos.context().newPage();
       await register.goto(base+'/inventory?tab=movements&org_id='+shop.tenantId+'&branch_id='+branch);
       const milkMoves=register.locator('tbody tr').filter({hasText:'Garden milk'});
       await milkMoves.first().waitFor();
       const checkRegister=async(label:string,type:string,before:number,after:number)=>{
         const entry=milkMoves.filter({hasText:type}).first();
         await entry.getByText(before+' → '+after,{exact:true}).waitFor({timeout:9000});
         console.log('Register',mode,label,before,after);
         await shot(register,'movements-'+label);
       };
       pos.on('dialog',(d:any)=>d.accept());
       await click(panel,'Hand over to rider');await panel.getByText('Print challan').waitFor();
       await shot(pos,'pickup');const pickup=await balances();
       await checkShelf('pickup');
       await checkRegister('pickup','Hybrid pickup',12,afterMilk);
       expect(pickup.sales).toHaveLength(0);expect(pickup.stock).toEqual({held:2,physical:afterMilk});
       if(example){expect((await stock(tea)).physical).toBe(13);expect(+pickup.custody).toBe(3)}
       const {assignment,ticket}=await current(id);
       expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(409);
       const code=(await list(identity?buyerKey:alice)).find((x:any)=>x.id===id).dispatch.pin;
       expect(code).toMatch(/^\d{8}$/);

       await twice();
       expect(assignedKey.length).toBeGreaterThan(8);
       const advance=async(action:string)=>claim(id,{assignment,event:randomUUID(),action},assignedKey);
       for(const action of ['on-the-way','arrived'])expect((await advance(action)).status).toBe(200);
       await twice();
       const milestone=async()=> (await host.query('SELECT ticket FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0].ticket;
       const first=await milestone();
       expect(first.onWay).toBeGreaterThanOrEqual(first.picked);
       expect(first.arrived).toBeGreaterThanOrEqual(first.onWay);
       expect((await advance('arrived')).status).toBe(200);
       await twice();
       expect((await milestone()).arrived).toBe(first.arrived);
       const effects=await q("SELECT (payload#>>'{}')::jsonb->'at' stamp FROM hybrid.effects WHERE kind='intent' AND operation=$1",'dispatch-'+assignment+'-arrived');
       expect(effects.map((e:any)=>e.stamp)).toEqual([first.arrived]);
       const allowed=await q("SELECT day::text business, closed FROM hybrid.posting ORDER BY day");
       console.log('JOIN calendar',mode,proof(allowed));
       const sample=Date.now();
       const locationPost=await fetch(origin+'/api/rider/location',{method:'POST',headers:{authorization:'Bearer '+assignedKey,'content-type':'application/json'},body:proof({latitude:33.71,longitude:73.01})});
       expect(locationPost.status).toBe(200);
       expect((await call('/rider/position',{lat:33.71,lng:73.01,at:sample},assignedKey)).status).toBe(200);
       const gps=await(await call('/customer/position/'+id,undefined,buyerKey)).json();
       expect(gps).toMatchObject({rider_latitude:33.71,rider_longitude:73.01});
       await twice();
       console.log('JOIN repeated arrival',mode,first.picked,first.onWay,first.arrived,sample,gps.gps_age_ms);
       const reopenPOS=async(p:any)=>{
         await p.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch)
         await click(p,'Order Center')
         await p.getByRole('searchbox').last().fill('Garden milk')
         await p.locator('[data-queue-id="'+id+'"]').click()
       }
       await driver.setViewportSize({width:360,height:700})
       await driver.goto(ride+'/chat/'+id)
       await driver.getByText('Staff confirmed',{exact:true}).waitFor()
       const quick='Arrived at your location'
       await driver.getByRole('button',{name:quick,exact:true}).click()
       await driver.getByText(quick,{exact:true}).filter({hasNot:driver.locator('button')}).first().waitFor()
       await driver.locator('span').getByText(quick,{exact:true}).or(driver.locator('span').filter({hasText:quick})).first().waitFor()
       expect(await driver.getByRole('button',{name:'On my way',exact:true}).count()).toBe(0)
       for(let i=0;i<9;i++){
         const line='Thread '+i+' '+('boundary '.repeat(10)).trim()
         await driver.getByPlaceholder('Message customer and shop…').fill(line)
         await click(driver,'Send')
         await driver.locator('span').filter({hasText:line}).first().waitFor()
       }
       const label=driver.getByText(/You ·/).last()
       expect(await label.innerText()).toMatch(/[0-9]+:[0-9]+:[0-9]+/)
       await driver.getByText('Staff confirmed',{exact:true}).scrollIntoViewIfNeeded()
       await label.scrollIntoViewIfNeeded()
       expect(await driver.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true)
       await shot(driver,'chat-narrow')
       console.log('JOIN quick reply, nine followups, scroll and seconds',mode)

       for(const p of [a,pos,driver])await p.context().setOffline(true)
       for(const p of [a,pos,driver]){
         const lost=await p.evaluate(async()=>{try{await fetch('/api/shop/hybrid-orders',{cache:'no-store'});return false}catch{return true}})
         expect(lost).toBe(true)
       }
       for(const p of [a,pos,driver])await p.context().setOffline(false)
       await visit('/orders/'+id)
       await a.getByText('Staff confirmed',{exact:true}).waitFor()
       await a.getByText(/Thread 8 boundary/).first().waitFor()
       await driver.reload()
       await driver.getByText('Staff confirmed',{exact:true}).waitFor()
       await driver.goto(ride+'/order/'+id)
       await reopenPOS(pos)
       await panel.getByText('Print challan').waitFor()
       console.log('JOIN three reopens',mode)
       await click(pos,'Live map');
       await pos.getByRole('status').filter({hasText:/· Arrived/}).first().waitFor();
       const age=pos.getByRole('status').filter({hasText:/Rider GPS/}).first();
       await age.waitFor();
       const sec=Number((await age.innerText()).match(/GPS (\d+) s ago/)[1]);
       const actual=(Date.now()-sample)/1000;
       console.log('JOIN GPS seconds displayed and elapsed',mode,sec,actual);
       expect(Math.abs(sec-actual)).toBeLessThan(6);
       await driver.context().setGeolocation({latitude:33.712,longitude:73.012,accuracy:12})
       await driver.context().grantPermissions(['geolocation'],{origin:ride})
       const nextFix=driver.waitForResponse((r:any)=>r.url().includes('/rider/position')&&r.ok(),{timeout:37000})
       await driver.bringToFront()
       await driver.reload()
       await nextFix
       const fresh=await(await call('/customer/position/'+id,undefined,buyerKey)).json()
       expect(fresh).toMatchObject({rider_latitude:33.712,rider_longitude:73.012})
       console.log('JOIN fresh fix after grant, foreground and reload',mode,fresh.gps_age_ms)
       await shot(driver,'task-narrow')

       await pos.getByRole('button',{name:'Close panel'}).click();
       expect(await balances()).toEqual(pickup);
       await driver.reload();
       await driver.getByRole('button',{name:'Delivered',exact:true}).waitFor();
       disconnected=true;await driver.context().setOffline(true);
       await click(driver,'Delivered');
       await driver.getByPlaceholder(/Expected /).fill(total.toFixed(2));
       await driver.getByPlaceholder('8-digit customer delivery code').fill(code);
       await click(driver,'Complete delivery');await driver.getByText(/Saved for sync/).waitFor();await shot(driver,'offline');
       expect((await host.query('SELECT proof FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0].proof).toBeNull();

       await q('UPDATE hybrid.posting SET closed=true');
       disconnected=false;await driver.context().setOffline(false);await driver.reload();
       await driver.getByText(/Submitted · Collected/).waitFor();
       expect(bad).toBe(422);
       expect((await call('/customer/position/'+id,undefined,buyerKey)).ok).toBe(false);
       const proofState=(await host.query('SELECT attempts,proof IS NOT NULL posted,unverified IS NULL resolved,pin IS NULL spent FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0];
       expect(proofState).toEqual({attempts:1,posted:true,resolved:true,spent:true});
       console.log('JOIN terminal privacy, one refused then accepted',mode);
       await twice();
       expect((await balances()).sales).toHaveLength(0);
       await q('UPDATE hybrid.posting SET closed=false');await twice();
       expect((await current(id)).stage).toBe('invoiced');
       await panel.getByText('Print invoice').waitFor();await a.getByTitle(/^HI-/).waitFor();
       await shot(a,'invoice');await shot(pos,'invoice-pos');
       await click(a,'View invoice');
       await a.getByRole('region',{name:'Final invoice'}).waitFor();
       const download=a.waitForEvent('download');
       await click(a,'Download PDF');
       const pdf=await download;
       expect(pdf.suggestedFilename()).toMatch(/^HI-[0-9a-f-]+\.pdf$/);
       expect((await import('node:fs')).statSync(await pdf.path()).size).toBeGreaterThan(1000);
       await shot(a,'final-document');
       await a.evaluate(()=>{const frame=HTMLIFrameElement.prototype;
         const win=Object.getOwnPropertyDescriptor(frame,'contentWindow')!.get!;
         Object.defineProperty(frame,'contentWindow',{configurable:true,get(){const w=win.call(this);w.print=()=>{(window as any).printedInvoice=w.document.body.innerText.includes('Sales invoice')};return w}})
       });
       await click(a,'Print invoice');
       await a.waitForFunction(()=>(window as any).printedInvoice);
       await click(a,'Close invoice');
       console.log('PASS authorized final invoice view, PDF and print',mode);
       await checkShelf('delivered');
       await checkRegister('delivered','Hybrid pickup',12,afterMilk);
       const delivered=await balances();
       const verifyDay=async(receipts:number)=>{
         const daily=await fetch(base+'/api/shop/dashboard/daily-activity?branchId='+branch,{headers});
         expect(daily.status).toBe(200);
         const metrics=await daily.json();
         expect(metrics).toMatchObject({salesToday:1,uniqueCustomersToday:0,anonymousSalesToday:1});
         if(!network){
           const report=await fetch(base+'/api/shop/day/summary?date='+metrics.date,{headers});
           const day=await report.json();expect(day.days).toHaveLength(1);
           expect(day.days[0].stats.expectedCash).toBe(receipts);
           expect(day.days[0].stats.salesScope).toMatchObject({counter:0,hybrid:610,count:1,total:610});
           expect(day.days[0].stats.riderCashReceived??0).toBe(receipts);
           expect(day.days[0].stats.cashCollected).toBe(0);
         }
         console.log('PASS dashboard and drawer',mode,metrics.date,receipts);
       };
       if(example)await verifyDay(0);
       expect(delivered.drawer).toBe(start.drawer);expect(delivered.sales).toHaveLength(1);
       let partial;
       const receipt={assignment,receipt:randomUUID(),amount:total*100,prior:0};
       if(example){
         await q("INSERT INTO users (id,tenant_id,username,name,role,password) SELECT $1,tenant_id,$2,'Second operator','admin',password FROM users WHERE tenant_id=$3 AND id=$4",randomUUID(),'observer-'+shop.tenantId,shop.tenantId,shop.owner)
         const second=await page(1350)
         if(network) {
           expect(cash['x-myshop-device-id']).not.toBe(headers['x-myshop-device-id'])
           await second.context().setExtraHTTPHeaders({'x-myshop-device-id':cash['x-myshop-device-id'],'x-myshop-device-token':cash['x-myshop-device-token']})
         }
         await second.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch)
         await second.fill('#login-username','observer-'+shop.tenantId);await second.fill('#login-password',PASSWORD)
         await second.press('#login-password','Enter')
         await click(second,'Order Center')
         await second.getByRole('searchbox').last().fill('Garden milk')
         await second.locator('[data-queue-id="'+id+'"]').click()
         console.log('JOIN distinct browser profiles',mode,network?'registered secondary terminal':'shared Simple terminal')
         const other=second.locator('[data-order="'+id+'"]')
         const amount=other.getByPlaceholder('Cash received')
         await amount.waitFor()
         expect(Number(await amount.getAttribute('max'))).toBe(610)
         await amount.fill('610')
         await panel.getByPlaceholder('Cash received').fill('200');await click(panel,'Confirm handover')
         await second.waitForFunction(()=>Number(document.querySelector('input[placeholder="Cash received"]')?.getAttribute('max'))===410)
         await amount.fill('610')
         expect(await amount.evaluate((e:HTMLInputElement)=>e.validity.rangeOverflow)).toBe(true)
         await amount.fill('410')
         expect(await amount.evaluate((e:HTMLInputElement)=>e.checkValidity())).toBe(true)
         console.log('JOIN second view cap',mode,610,410)
         await second.context().close()
         await panel.getByText(/With rider PKR 410.00/).waitFor();await twice();
         await driver.goto(ride+'/cash');await driver.locator("dl").filter({hasText:/With rider[^0-9]*410/}).waitFor();
         await driver.locator('.r-stat-card__value').nth(1).filter({hasText:'610'}).waitFor();
         await verifyDay(200);
         partial=await balances();expect(partial.drawer-start.drawer).toBe(200);
         expect(await linkedBalance()).toBe(openingLinked+200);
         expect(partial.books).toEqual([{code:'11101',value:'200.00'},{code:'11180',value:'410.00'},{code:'11301',value:'-180.00'},{code:'41001',value:'-610.00'},{code:'51001',value:'180.00'}]);
         expect(partial.sales).toEqual(delivered.sales);
         const interim=await S.shifts.getShiftStats(shop.tenantId,(await S.shifts.getCurrentShift(shop.tenantId,shop.owner,till)).id);
         expect(interim).toMatchObject({riderCashReceived:200,cashCollected:0,totalSales:0});
         console.log('HANDOVER '+proof({mode,partial,slip:{counter:interim.cashCollected,receipts:interim.riderCashReceived,expected:interim.expectedCash}}));
         await shot(driver,'partial');
       }
       await panel.getByPlaceholder('Cash received').fill(example?'410':'190');
       await click(panel,'Confirm handover');await panel.getByText(/With rider PKR 0.00/).waitFor();
       await shot(pos,'handover');
       // Browser sign-in rotates the synthetic owner's one active session.
       headers.authorization='Bearer '+(await q('SELECT token FROM user_sessions WHERE tenant_id=$1 AND user_id=$2',shop.tenantId,shop.owner))[0].token;
       if(example)await verifyDay(610);
       const end=await balances();expect(end.drawer-start.drawer).toBe(total);
       expect((await assign(id,'cash',receipt,cash)).status).toBe(409);
       await twice();expect(await balances()).toEqual(end);
       expect(await linkedBalance()).toBe(openingLinked+total);
       console.log('PASS delayed install prompt, linked balance and duplicate handover',mode);
       await driver.goto(ride+'/cash');await driver.locator("dl").filter({hasText:/With rider[^0-9]*0/}).waitFor();
       const stats=await S.shifts.getShiftStats(shop.tenantId,(await S.shifts.getCurrentShift(shop.tenantId,shop.owner,till)).id);
       expect(stats).toMatchObject({riderCashReceived:total,cashCollected:0,totalSales:0});
       if(example)console.log('FINALSLIP '+proof({mode,counter:stats.cashCollected,receipts:stats.riderCashReceived,expected:stats.expectedCash}));
       await driver.locator('.r-stat-card__value').nth(1).filter({hasText:String(total)}).waitFor();
       await shot(driver,'cash');
       if(example){
         await driver.goto(ride+'/earnings');
         await driver.getByText('7-day deliveries',{exact:true}).waitFor();
         await driver.getByText(/610/).first().waitFor();await shot(driver,'earnings');
       }
       await driver.goto(ride+'/queue');await click(driver,'Done');await driver.getByText(new RegExp(id.slice(0,8),'i')).first().waitFor();await shot(driver,'done');
       await driver.getByText(example?'2 lines · 3 units':'1 line · 1 unit',{exact:false}).first().waitFor();
       if(example)expect(end.books).toEqual([{code:'11101',value:'610.00'},{code:'11180',value:'0.00'},{code:'11301',value:'-180.00'},{code:'41001',value:'-610.00'},{code:'51001',value:'180.00'}]);
       else expect(end.books).toEqual([{code:'11101',value:'190.00'},{code:'11180',value:'0.00'},{code:'11301',value:'-60.00'},{code:'41001',value:'-190.00'},{code:'51001',value:'60.00'}]);
       console.log('JOIN books',mode,proof({sale:end.sales.length,drawer:end.drawer-start.drawer,held:end.custody,books:end.books}));
       log('delivery',{id,assignment,ticket,start,pickup,delivered,end});
       await assertBooks(S.db,shop.tenantId);
       if(identity){
         expect((await q('SELECT count(*)::int n FROM hybrid.receipts WHERE id=$1',id))[0].n).toBe(2);
         expect(+end.custody).toBe(0);
         expect((await list(buyerKey)).filter((x:any)=>x.id===id)).toHaveLength(1);
         activeConnector=undefined;console.log('Unified identity and POS settlement',mode,delivered.drawer,end.drawer);
         expect(errors).toEqual([]);
       }
       // A mistaken failure entered before handover must not strand the Rider outbox.
       const next=await draft(),job=randomUUID();
       if(identity){
         expect((await call('/orders',next,buyerKey,'2')).status).toBe(202); // mapped, in-range pin
       }else await send(next);
       await twice();
       expect((await staff(next.id,'accept',1,cash)).status).toBe(200);
       expect((await assign(next.id,'assign',{assignment:job,rider:identity?.rider.id??rider},cash)).status).toBe(200);
       await twice();await driver.goto(ride+'/queue');await accept(next.id);
       await driver.getByRole('checkbox',{name:/received the goods/}).check();await twice();
       await click(driver,'Failed delivery');
       await driver.getByPlaceholder('Cash collected, including zero').fill('2.50');
       await driver.getByPlaceholder('What happened?').fill('Premature');
       await click(driver,'Mark failed');await driver.getByText(/Waiting for shop pickup/).waitFor();
       await twice();expect((await current(next.id)).proof).toBeNull();
       expect((await assign(next.id,'pickup',{assignment:job,confirmed:true},cash)).status).toBe(200);
       await twice();await checkShelf('synced-pickup');await driver.reload();
       await driver.getByText(/Physical pickup was not confirmed/).waitFor();
       await shot(driver,'retry');
       if(!example){
         // A stale device clock must not consume a code or keep retransmitting after reload.
         // Exercise the real built Rider against the same isolated dispatch API.
         let reports=0;
         driver.on('request',(req:any)=>{
           if(req.method()==='POST'&&new URL(req.url()).pathname.endsWith('/dispatch/'+next.id)&&
             new URL(req.url()).origin===ride)reports++;
         });
         await driver.evaluate(()=>{const now=Date.now;Date.now=()=>now()+3600000});
         await click(driver,'Delivered');
         await driver.getByPlaceholder(/Expected /).fill('190');
         await driver.getByPlaceholder('8-digit customer delivery code').fill(String(10**7));
         await click(driver,'Complete delivery');
         await driver.getByText(/Clock synchronization issue/).waitFor();
         await driver.reload();
         await driver.getByText(/Clock synchronization issue/).waitFor();
         expect(reports).toBe(1);
         const gate=(await host.query('SELECT attempts, proof IS NULL AS clean FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,next.id])).rows[0];
         expect(gate).toEqual({attempts:0,clean:true});
         await shot(driver,'clock-refusal');
         await driver.evaluate(()=>{const now=Date.now;Date.now=()=>now()+100});
         console.log('PASS Rider clock refusal persists without replay',mode);
       }
       await click(driver,'Failed delivery');
       const field=driver.getByPlaceholder('Cash collected, including zero');
       expect(await field.inputValue()).toBe('');
       await field.fill('0');await driver.getByPlaceholder('What happened?').fill('PRIVATE-FAILED-DELIVERY');
       await click(driver,'Mark failed');await driver.getByText(/Submitted · Collected/).waitFor();
       await twice();expect((await current(next.id)).stage).toBe('failed');
       if(example){
         const failed=(await list(buyerKey)).find((x:any)=>x.id===next.id);
         expect(failed.dispatch).toMatchObject({stage:'failed',failure:'unreachable',ticket:{held:0},pin:null});
         expect(proof(failed)).not.toContain('PRIVATE-FAILED-DELIVERY');
         expect(failed.dispatch).not.toHaveProperty('proof');
         await visit('/orders/'+next.id);
         await a.getByText('Delivery unsuccessful',{exact:true}).waitFor();
         await a.getByText("We couldn't reach you",{exact:true}).waitFor();
         await shot(a,'failed-before');
       }
       await checkShelf('failed');
       await checkRegister('failed','Hybrid pickup',afterMilk,afterMilk-1);
       const [lot]=await q('SELECT * FROM hybrid.custody WHERE id=$1',next.id);
       await pos.locator('[data-queue-id="'+next.id+'"]').click();
       const failedPanel=pos.locator('[data-order="'+next.id+'"]');
       await failedPanel.locator('select').selectOption('sellable');
       await click(failedPanel,'Record inspection');
       await failedPanel.getByText('Failed · Inspected').first().waitFor();
       expect((await assign(next.id,'inspect',{assignment:job,lots:{[lot.lot]:'sellable'},confirmed:true},cash)).status).toBe(409);
       await twice();expect(await balances()).toEqual(end);
       if(example){
         expect(start.drawer).toBe(0);expect(end.drawer).toBe(610);
         expect((await call('/customer/chat/'+next.id,undefined,buyerKey)).ok).toBe(false);
         expect((await call('/customer/chat/'+id,{body:'After close'},buyerKey)).ok).toBe(false);
         expect(proof(await list(buyerKey))).not.toContain('INTERNAL-AUDIT-');
         await a.reload();await a.getByText('Delivery unsuccessful',{exact:true}).waitFor();
         expect(await a.locator('body').innerText()).not.toMatch(/Delivery code|Invalid Date|PRIVATE-FAILED|Cancelled|Invoice HI/);
         await shot(a,'failed-after');
         await failedPanel.getByText(/Garden milk × 1 · Sellable/).waitFor();
         await pos.getByText('History',{exact:true}).last().click();
         await pos.getByText(new RegExp('H-'+id.slice(0,8),'i')).last().waitFor();
         const privateDetails=pos.locator('a[href^="tel:"], [data-queue-id] span, [data-queue-id] p').filter({hasText:/\+92|Synthetic Customer/});
         const mask=[privateDetails,pos.getByText(/^(Synthetic Customer A|Test address A|Synthetic address 02|Failure reason)/),pos.getByText(/\+923/)];
         await pos.screenshot({path:resolve(env.JOIN9_DIR!,mode+'-inspected.png'),mask,maskColor:'#CBD5E1'});
         await pos.locator('[data-queue-id="'+id+'"]').click();
         await pos.getByText('Timeline',{exact:true}).last().click();
         for(const amount of [200,410])await pos.getByText('Received by shop staff · PKR '+amount+'.00',{exact:false}).waitFor();
         await pos.screenshot({path:resolve(env.JOIN9_DIR!,mode+'-timeline.png'),mask,maskColor:'#CBD5E1'});
         const snap=await (await staff('',undefined,1,cash)).json();
         const selected=snap.orders.find((o:any)=>o.id===id);
         expect(selected.receipts.map((r:any)=>r.amount)).toEqual([20000,41000]);
         expect(selected.transitions.some((e:any)=>e.state==='accepted')).toBe(true);
         expect(snap.orders.filter((o:any)=>o.buyer===selected.buyer&&o.id!==id).map((o:any)=>o.id)).toEqual([next.id]);
         console.log('PASS failed outcome before/after, private notes, closed chat, same buyer, receipts, timeline and zero opening',mode);
       }
       await checkShelf('inspected');
       await checkRegister('inspected','Hybrid return',afterMilk-1,afterMilk);
       if(example){
         const cancelled=await draft();
         expect((await call('/orders',cancelled,buyerKey,'2')).status).toBe(202);
         await twice();
         expect((await cancel(cancelled.id,buyerKey)).ok).toBe(true);
         await twice();
         expect((await row(cancelled.id)).state).toBe('cancelled');
         await visit('/orders/'+cancelled.id);
         await a.getByText('Cancelled at your request').first().waitFor();
         expect(await a.locator('body').innerText()).not.toMatch(/Delivery unsuccessful|Delivery code|Invalid Date|Invoice HI/);
         expect(await balances()).toEqual(end);
         console.log('PASS genuine cancellation and unchanged balances',mode);
       }
       expect(errors).toEqual([]);
     }catch(e){
       console.log('Synthetic browser flow failed',mode,'UI content and credentials withheld');
       throw e;
     }finally{if(identity)identity.active=false;rs.close();for(const p of [a,pos,driver])await p.context().close();if(example){await product({maximum:3,price:190});await product({ratio:6},tea);await twice()}}
   });
   it('retains failed cash, restores only inspected lots, handles partial COD and rejects missing evidence',async()=>{
     const original=await stock();
     for(const failed of [true,false]){
       const draftOrder=await draft(),{id}=draftOrder;
       await send(draftOrder);await twice();expect((await staff(id,'accept',1,cash)).status).toBe(200);
       const assignment=randomUUID();
       if(failed){
         const old=randomUUID();
         expect((await assign(id,'assign',{assignment:old,rider:'other-driver'},cash)).status).toBe(200);
         await twice();
         const decline={action:'reject',assignment:old,event:randomUUID()};
         expect((await claim(id,decline,bob)).status).toBe(200);
         expect((await claim(id,decline,bob)).status).toBe(200);
         expect((await claim(id,{...decline,action:'authorize'},bob)).status).toBe(409);
         await twice();
         expect((await row(id)).reason).toBe('Rider declined');
       }
       expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);
       await twice();
       expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(409);
       expect((await claim(id,{assignment,event:randomUUID(),action:'authorize'})).status).toBe(200);
       await twice();
       expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);
       await twice();
       expect((await cancel(id)).status).toBe(409);
       const trip=(action:string)=>claim(id,{assignment,event:randomUUID(),action});
       expect((await trip('arrived')).status).toBe(409);
       expect((await trip('on-the-way')).status).toBe(200);
       expect((await trip('arrived')).status).toBe(200);
       expect((await trip('on-the-way')).status).toBe(409);
       if(failed){
         expect((await call('/rider/chat/'+id,undefined,bob)).ok).toBe(false);
         expect((await call('/rider/chat/'+id,{body:'Former rider'},bob)).ok).toBe(false);
         expect((await call('/rider/chat/'+id,undefined,carla)).ok).toBe(true);
         console.log('PASS reassigned chat excludes former rider',mode);
       }
       expect((await (await call('/customer/position/'+id)).json()).rider_latitude).toBeNull();
       expect((await call('/rider/position',{lat:33.70,lng:73.01,at:Date.now()-65000},carla)).status).toBe(409);
       expect((await call('/rider/position',{lat:33.70,lng:73.01,at:Date.now()},carla)).status).toBe(200);
       expect((await (await call('/customer/position/'+id)).json()).rider_latitude).toBe(33.70);
       expect((await call('/customer/position/'+id)).status).toBe(200);
       expect((await call('/customer/position/'+id,undefined,bob)).status).not.toBe(200);
       expect((await (await call('/customer/eta/'+id)).json()).eta_minutes).toBeNull();
       const route=await (await call('/rider/route',undefined,carla)).json();
       expect(route.stops.some((stop:any)=>stop.order_id===id)).toBe(true);
       const code=(await list()).find((x:any)=>x.id===id).dispatch.pin;
       const report={assignment,event:randomUUID(),action:failed?'failed':'delivered',reason:'Rejected',pin:code,occurred:Date.now()};
       expect((await claim(id,report)).status).toBe(409);
       if(!failed){
         expect((await claim(id,{...report,collected:7325,pin:'wrong'})).status).toBe(422);
         await twice();
         expect((await current(id)).unverified.collected).toBe(7325);
         expect((await current(id)).proof).toBeNull();
       }
       for(let n=0;n<2;n++)expect((await claim(id,{...report,collected:7325})).status).toBe(200);
       expect((await claim(id,{...report,collected:19000})).status).toBe(409);
       const before=await balances();
       if(!failed){
         await q("CREATE FUNCTION interrupt_post() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$; CREATE TRIGGER interrupt_post BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION interrupt_post()");
         await twice();expect((await current(id)).stage).toBe('transit');expect((await balances()).sales).toEqual(before.sales);
         await q('DROP TRIGGER interrupt_post ON ledger_entries; DROP FUNCTION interrupt_post()');
       }
       await twice();
       const d=await current(id);
       const invoicePath='/orders/'+id+'/invoice';
       expect((await call(invoicePath,undefined,bob)).ok).toBe(false);
       const financial=await balances();
       for(let n=0;n<2;n++){
         const response=await call(invoicePath);
         expect(response.ok).toBe(!failed);
         if(!failed){
           const data=await response.json();expect(data.invoice).toBe(d.ticket.invoice);
           expect(data).not.toHaveProperty('pin');expect(data).not.toHaveProperty('proof');
         }
       }
       expect((await balances()).sales).toEqual(financial.sales);
       expect(d.proof.collected).toBe(7325);
       if(failed){
         expect(d.stage).toBe('failed');expect((await balances()).sales).toEqual(before.sales);
         const [l]=await q('SELECT * FROM hybrid.custody WHERE id=$1',id);
         expect(l.warehouse).toBe(shop.warehouseId);expect(l.warehouse).not.toBe(branch);
         const inspection={assignment,lots:{[l.lot]:'sellable'},confirmed:true};
         expect((await assign(id,'inspect',inspection,cash)).status).toBe(200);
         expect((await assign(id,'inspect',inspection,cash)).status).toBe(409);
         expect(await stock()).toEqual(original);
       }else{
         expect(d.ticket.difference).toBe(11675);
         expect((await balances()).sales.at(-1)).toMatchObject({total_paid:'73.25',grand_total:'190.00'});
         const payment={assignment,receipt:randomUUID(),amount:5000,prior:0};
         expect((await assign(id,'cash',payment,cash)).status).toBe(200);
         expect((await current(id)).ticket.handed).toBe(5000);
         expect((await assign(id,'cash',{...payment,receipt:randomUUID()},cash)).status).toBe(409);
       }
       await twice();await assertBooks(S.db,shop.tenantId);
     }
   });
   for(const action of ['delivered','failed'])for(const early of [true,false]){
     it((early?'recovers from premature ':'supports offline pickup before delayed ')+action,async()=>{
       const order=await draft(),{id}=order,assignment=randomUUID();
       await send(order);await twice();
       expect((await staff(id,'accept',1,cash)).status).toBe(200);
       expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);
       await twice();
       expect((await claim(id,{action:'authorize',assignment,event:randomUUID()})).status).toBe(200);
       await twice();
       const pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
       const report=()=>({assignment,event:randomUUID(),action,reason:'Rejected',pin,occurred:Date.now(),collected:action==='failed'?725:19000});
       const hosted=async()=>(await host.query('SELECT * FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0];
       const before=await balances(),stale=report();
       const pickup=()=>assign(id,'pickup',{assignment,confirmed:true},cash);
       if(early){
         const submitted=await claim(id,stale);
         await twice();
         const local=await current(id),remote=await hosted(),unchanged=JSON.stringify(await balances())===JSON.stringify(before);
         const result=await pickup();
         console.log('PICKUP',mode,action,'early',submitted.status,'local proof',!!local.proof,'host proof',!!remote.proof,'unchanged',unchanged,'pickup',result.status);
         expect(unchanged).toBe(true);
         expect(remote.unverified).toMatchObject({event:stale.event,collected:stale.collected});
         expect(result.status).toBe(200);
         expect(submitted.status).toBe(202);
         expect(local).toMatchObject({stage:'authorized',proof:null});
         expect(remote).toMatchObject({stage:'authorized',proof:null,pin,attempts:0});
       }else expect((await pickup()).status).toBe(200);
       const taken=await balances(),delivery=report();
       expect(Number(taken.custody)).toBe(Number(before.custody)+1);
       expect(taken).toEqual({...before,stock:{held:before.stock.held-1,physical:before.stock.physical-1},custody:taken.custody});
       expect((await hosted()).stage).toBe('authorized');
       if(!early){
         const response=await claim(id,delivery);
         console.log('PICKUP',mode,action,'offline',response.status,'host proof',!!(await hosted()).proof);
         expect(response.status).toBe(202);
         expect(await response.json()).toEqual({waitingForPickup:true});
         expect((await claim(id,delivery)).status).toBe(202);
         expect((await hosted()).proof).toBeNull();
         expect(await balances()).toEqual(taken);
       }
       await twice();
       if(!early)expect((await current(id)).proof.event).toBe(delivery.event);
       if(early){
         expect(await balances()).toEqual(taken);
         expect((await current(id)).proof).toBeNull();
         const rejected=await claim(id,stale);
         expect(rejected.status).toBe(409);
         expect(await rejected.json()).toMatchObject({beforePickup:true});
         expect((await hosted()).unverified).toBeNull();
         const audit=await host.query("SELECT action FROM hybrid.audit WHERE tenant=$1 AND actor=$2 AND action LIKE 'before pickup %' AND action LIKE $3",[mode,rider,'%'+stale.event+'%']);
         expect(audit.rows).toHaveLength(1);
         expect(JSON.parse(audit.rows[0].action.slice('before pickup '.length)).report).toMatchObject({event:stale.event,collected:stale.collected});
         expect((await claim(id,{...delivery,occurred:Date.now()+3600000})).status).toBe(409);
         expect((await hosted()).pin).toBe(pin);
       }
       for(let n=0;n<2;n++)expect((await claim(id,delivery)).status).toBe(200);
       await twice();
       const done=await balances(),final=await current(id);
       console.log('PICKUP',mode,action,early?'recovered':'delayed',final.stage,'new sales',done.sales.length-before.sales.length);
       expect(final.stage).toBe(action==='failed'?'failed':'invoiced');
       expect(final.proof).toMatchObject({event:delivery.event,occurred:delivery.occurred,collected:delivery.collected});
       expect(done.sales.length).toBe(before.sales.length+(action==='failed'?0:1));
       expect(done.stock).toEqual(taken.stock);
       if(action==='failed')expect(done).toEqual(taken);
       await twice();expect(await balances()).toEqual(done);
       if(action==='failed'){
         const [l]=await q('SELECT * FROM hybrid.custody WHERE id=$1',id);
         expect((await assign(id,'inspect',{assignment,lots:{[l.lot]:'sellable'},confirmed:true},cash)).status).toBe(200);
         await twice();
         expect(await stock()).toEqual({...before.stock,held:before.stock.held-1});
       }
       await assertBooks(S.db,shop.tenantId);
     });
   }
   it('allows reviewed cancellation before pickup and preserves an offline wrong-code receipt',async()=>{
     for(const release of [true,false]){
       const original=await balances(),order=await draft(),{id}=order,assignment=randomUUID();
       await send(order);await twice();
       expect((await staff(id,'accept',1,cash)).status).toBe(200);
       expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);
       await twice();
       expect((await claim(id,{action:'authorize',assignment,event:randomUUID()})).status).toBe(200);
       await twice();
       if(!release)expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);
       const before=await balances();
       const report={action:'delivered',assignment,event:randomUUID(),occurred:Date.now(),collected:300,pin:'wrong'};
       expect((await claim(id,report)).status).toBe(202);
       expect((await claim(id,{...report,collected:0})).status).toBe(409);
       expect((await claim(id,{...report,action:'failed',reason:'Conflict'})).status).toBe(409);
       if(release){
         expect((await cancel(id)).ok).toBe(true);await twice();
         expect((await row(id)).state).toBe('review');
         expect((await staff(id,'release',3)).status).toBe(200);await twice();
         expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(409);
         expect(await balances()).toEqual(original);
       }else{
         await twice();
         expect((await current(id)).unverified).toMatchObject({collected:300,event:report.event,occurred:report.occurred});
         expect((await claim(id,report)).status).toBe(422);
         expect(await balances()).toEqual(before);
         const pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
         expect((await claim(id,{...report,pin})).status).toBe(200);
         await twice();
         expect((await current(id)).stage).toBe('invoiced');
         expect((await balances()).sales).toHaveLength(original.sales.length+1);
       }
       await assertBooks(S.db,shop.tenantId);
     }
   });
   it('fulfills taxable discounted components at their allocated cost without repricing',async()=>{
     const tenant=shop.tenantId;
     await q("UPDATE shop_products SET tax_rate=CASE WHEN id=$2 THEN 17 ELSE 5 END WHERE tenant_id=$1",tenant,sku);
     await q("INSERT INTO shop_policies(tenant_id,sales_tax_registered,tax_inclusive,sales_tax_registration_no) VALUES($1,true,false,'SYNTHETIC') ON CONFLICT(tenant_id) DO UPDATE SET sales_tax_registered=true,tax_inclusive=false,sales_tax_registration_no='SYNTHETIC',sales_tax_needs_review=false",tenant);
     await twice();
     const d=await draft('1',sku,[[rice,'1.5'],['deal-duo','1']]),{id}=d;
     expect((await call('/orders',d,alice,'2')).status).toBe(202);
     await twice();
     expect((await staff(id,'accept',1,cash)).status).toBe(200);
     expect((await row(id)).state).toBe('accepted');
     const assignment=randomUUID();
     expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);
     await twice();
     expect((await claim(id,{assignment,event:randomUUID(),action:'authorize'})).status).toBe(200);
     await twice();
     expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);
     await q('UPDATE shop_products SET cost_price=999 WHERE id=$1',sku);
     await twice();
     const pin=(await list()).find((x:any)=>x.id===id).dispatch.pin;
     expect((await claim(id,{assignment,event:randomUUID(),action:'delivered',occurred:Date.now(),collected:91530,pin})).status).toBe(200);
     await twice();
     const {ticket}=await current(id);
     expect(ticket).toMatchObject({tax:10530,discount:3000,difference:0});
     const [totals]=await q('SELECT sum(subtotal)::float gross,sum(tax_amount)::float tax,sum(discount_amount)::float discount,sum(quantity*unit_cost_at_sale)::float cost FROM shop_sale_items WHERE sale_id=$1',ticket.sale);
     expect(totals).toEqual({gross:915.30,tax:105.30,discount:30,cost:270});
     log('tax-delivery',{id,assignment,ticket,totals});
     await assertBooks(S.db,tenant);
   });
   it('records last-unit custody and quarantines a rejected batch without a second deduction',async()=>{
     await product({visible:true,safety:0},extra);
     await q('UPDATE shop_inventory SET quantity_on_hand=1 WHERE product_id=$1',extra);
     await q('UPDATE inventory_batches SET quantity_remaining=1 WHERE product_id=$1',extra);
     await twice();
     const d=await draft('1',extra),{id}=d,assignment=randomUUID();
     expect((await call('/orders',d,alice,'2')).status).toBe(202);
     await twice();
     expect((await staff(id,'accept',1,cash)).status).toBe(200);
     expect((await assign(id,'assign',{assignment,rider},cash)).status).toBe(200);
     await twice();
     await claim(id,{assignment,event:randomUUID(),action:'authorize'});await twice();
     expect((await assign(id,'pickup',{assignment,confirmed:true},cash)).status).toBe(200);
     expect(await stock(extra)).toEqual({physical:0,held:0});
     await twice();
     await claim(id,{assignment,event:randomUUID(),action:'failed',reason:'damaged',collected:0,occurred:Date.now()});
     await twice();
     const [l]=await q('SELECT * FROM hybrid.custody WHERE id=$1',id);
     expect((await assign(id,'inspect',{assignment,lots:{[l.lot]:'damaged'},confirmed:true},cash)).status).toBe(200);
     expect(await stock(extra)).toEqual({physical:0,held:0});
     expect((await q('SELECT inspection FROM hybrid.custody WHERE id=$1',id))[0].inspection).toBe('damaged');
   });
   it('preserves Hybrid access through encrypted backup and restore',async()=>{
     const result=execFileSync(process.execPath,['hybrid-tests/backup-access.cjs'],
       {windowsHide:true,encoding:'utf8',timeout:120000});
     expect(result).toContain('PASS Hybrid encrypted restore');
     console.log(result.trim());
   });
   it('validates protected configuration and authenticated replacement, fencing stale and duplicate workers',async()=>{
     const {localRuntime,credentials}=await import('../hybrid/runtime.js');
     const {writeFileSync}=await import('node:fs');
     const binding={...s,installation:'replacement-'+mode};
     const replacementCert=network?'e':'d';
     const cert=lab.keys(replacementCert),secret=env.PGPASSWORD;
     const token=(await q('SELECT token FROM user_sessions WHERE tenant_id=$1 AND user_id=$2',shop.tenantId,shop.owner))[0].token;
     const cfg={binding,device:binding.installation,tenant:shop.tenantId,branch,warehouse:shop.warehouseId,origin:server.origin,
       schedule:rules.schedule,cashCode:'11180',differenceCode:'11181',enabled:true,entitledUntil:Date.now()+120000,
       worker:secret,editor:secret,key:String(cert.key),cert:String(cert.cert),ca:String(cert.ca)};
     const data=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
       "Add-Type -AssemblyName System.Security;[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()),$null,'CurrentUser')))"],
       {windowsHide:true,input:proof(cfg)});
     const file=path('.dpapi');writeFileSync(file,data);
     const config=credentials(file),options={...opt,MYSHOP_HYBRID_DEVICE:binding.installation,DATABASE_URL:env.DATABASE_URL};
     expect(()=>localRuntime(config,{...options,MYSHOP_MODE:'network-terminal'})).toThrow();
     expect(()=>localRuntime(config,{...options,MYSHOP_HYBRID_DEVICE:'other-pc'})).toThrow();
     const agent=localRuntime(config,options);
     try{
       const next=server.remote(binding,replacementCert);
       const grant=await admin.approve(binding,next.fingerprint,1);
       await expect(agent.register(grant,'invalid',secret)).rejects.toThrow();
       await agent.register(grant,token,secret);
       const [state]=await q('SELECT installation,paused,review,generation FROM hybrid.site WHERE tenant=$1 AND branch=$2',mode,s.branch);
       expect(state).toMatchObject({installation:binding.installation,paused:true,review:true,generation:2});
       await expect(remote.send('acquire',{epoch:lab.epoch()})).rejects.toThrow();
       const stop=new AbortController(),run=agent.supervise(stop.signal);
       try{
         for(let i=0;i<30&&!(await q("SELECT FROM pg_locks WHERE locktype='advisory' AND classid=1215 AND objid=302")).length;i++)await new Promise(r=>setTimeout(r,100));
         await expect(bridge().once()).rejects.toThrow(/duplicate connector/);
       }finally{stop.abort();await run}
       await admin.change(binding,'revoke',2);
       await expect(next.send('acquire',{epoch:lab.epoch()})).rejects.toThrow();
     }finally{await agent.close()}
   });
 }else if(env.WP5_SUITE==='tax'){
   it('uses verified POS tax terms, blocks stale or old clients and rechecks at acceptance',async()=>{
     const tenant=shop.tenantId;
     const initial=await draft();
     await q('UPDATE shop_products SET tax_rate=CASE WHEN id=$2 THEN 17 ELSE 5 END WHERE tenant_id=$1',tenant,sku);
     await twice();
     expect(card(await read()).revision).toBe(initial.lines[0].revision);
     await q(`INSERT INTO shop_policies(tenant_id,sales_tax_registered,tax_inclusive,sales_tax_registration_no)
       VALUES($1,true,false,'SYNTHETIC-REGISTRATION')
       ON CONFLICT(tenant_id) DO UPDATE SET sales_tax_registered=true,tax_inclusive=false,
       sales_tax_registration_no=excluded.sales_tax_registration_no,sales_tax_needs_review=false`,tenant);
     await twice();
     expect(proof(await read())).not.toContain('SYNTHETIC-REGISTRATION');
     expect((await call('/orders',initial,alice,'2')).status).toBe(409);
     const {chromium}=createRequire(import.meta.url)('playwright');
     browser=await chromium.launch({executablePath:env.CHROMIUM_PATH,headless:true,
       args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
     const taxable=await phone();
     const page=await signIn(taxable,carla);
     await addItem(page);
     await visit(page,'/cart');
     await page.locator('.summary-row.total').getByText(/222[.]30?\b/).waitFor();
     await page.screenshot({path:join(resolve('../docs'),mode+'-tax-cart.png')});
     await checkout(page);
     const [reply]=await Promise.all([page.waitForResponse((r:any)=>r.request().method()==='POST'&&r.url().endsWith('/orders')),
       place(page)]);
     expect(reply.status()).toBe(202);
     const submitted=await reply.json();
     await taxable.close();
     await twice();
     expect((await row(submitted.id)).request.quote.subtotal).toBe(22230);
     expect((await staff(submitted.id,'decline')).status).toBe(200);
     await twice();
     const d=await draft('1',sku,[[rice,'1.5'],['deal-duo','1']]);
     expect((await call('/orders',d)).status).toBe(426);
     for(let n=0;n<2;n++)expect((await call('/orders',d,alice,'2')).status).toBe(202);
     await twice();
     const saved=await row(d.id);
     expect(saved.state).toBe('awaiting');
     expect(saved.request.quote).toMatchObject({subtotal:91530,items:[
       {amount:22230,tax:3230,net:19000},{amount:28350,tax:1350,net:27000},
       {amount:40950,tax:5950,net:35000,detail:[{discountAmount:15},{discountAmount:15}]}]});
     expect((await stock()).held).toBe(5);
     await q('UPDATE shop_policies SET tax_inclusive=true WHERE tenant_id=$1',tenant);
     expect((await staff(d.id,'accept')).status).toBe(200);
     expect((await row(d.id)).state).toBe('changed');
     expect((await stock()).held).toBe(2);
     await twice();
     const revision={...await draft('1',sku,[[rice,'1.5'],['deal-duo','1']]),replaces:d.id};
     expect((await call('/orders',revision,alice,'2')).status).toBe(202);
     await twice();
     const next=await row(revision.id);
     expect(next.request.quote.subtotal).toBe(81000);
     expect(next.request.quote.items[0]).toMatchObject({tax:2761,net:16239,amount:19000,inclusive:true});
     expect((await staff(revision.id,'decline')).status).toBe(200);
     await q('UPDATE shop_policies SET sales_tax_needs_review=true WHERE tenant_id=$1',tenant);
     await twice();
     expect((await read()).products).toHaveLength(0);
     expect((await stock()).held).toBe(2);
     await expect(worker.query('SELECT * FROM public.shop_policies')).rejects.toThrow();
     expect((await worker.query('SELECT * FROM hybrid.item_tax')).rows).toHaveLength(0);
     await assertBooks(S.db,tenant);
     log('tax',{exclusive:saved.request.quote.subtotal,inclusive:next.request.quote.subtotal});
   });
 }else if(env.WP5_SUITE==='startup')it('compares clean publication and lease recovery with the real scheduler',async()=>{
   const {startup,interruptAfterAcquire}=await import('./startup.mjs');
   const tenant=shop.tenantId;
   await q(`INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price)
      SELECT $1,'load-'||i,'Pantry item '||i,'pcs','item-'||i,'fresh',180,60 FROM generate_series(1,4997) i`,tenant);
   await q(`INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand)
      SELECT $1,$2,id,12 FROM shop_products WHERE tenant_id=$1 AND id LIKE 'load-%'`,tenant,shop.warehouseId);
   for(const variant of ['initial','clean-restart','interrupted']){
     if(variant==='interrupted')await interruptAfterAcquire(bridge,remote);
     const mark='Pantry '+variant;
     await q("UPDATE shop_products SET name=$1 WHERE id='load-1'",mark);
     const result=await startup({mode,variant,host,local,bridge,remote,read,readiness,mark});
     console.log('R2 '+proof(result));
     expect(result.ready).toBeGreaterThanOrEqual(result.verified);
     expect(result.verified).toBeGreaterThanOrEqual(result.publication);
     expect(result.attempts.filter((a:any)=>a.sent>0).length).toBeGreaterThan(10);
     if(variant==='interrupted'){
       expect(result.initialLease).toBeGreaterThan(0);
       expect(result.attempts.some((a:any)=>a.failed==='acquire')).toBe(true);
       expect(result.retries.length).toBeGreaterThan(0);
     }else expect(result.initialLease).toBe(0);
   }
 });else if(env.WP5_SUITE==='scheduled')it('exercises the live scheduler, backlog, outage and unattended expiry',async()=>{
   const {scheduledLoad}=await import('./scheduled.mjs');
   await purchase(S.procurement,shop,[{productId:sku,qty:800,cost:60}]);
   for(const count of [500,5000]){
     const tenant=shop.tenantId;
     await q(`INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price)
        SELECT $1,'load-'||i,'Pantry item '||i,'pcs','item-'||i,'fresh',180,60 FROM generate_series($2::int,$3::int) i`,tenant,count===500?1:498,count-3);
     await q(`INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand)
        SELECT $1,$2,id,12 FROM shop_products WHERE tenant_id=$1 AND id LIKE 'load-%' ON CONFLICT DO NOTHING`,tenant,shop.warehouseId);

     const result=await scheduledLoad({mode,count,host,local,remote,bridge,read,send,draft,sale,row,stock,readiness,
       ageOrder:(deadline:number|undefined)=>{clock=deadline}});
     console.log('R1 '+proof(result));
     expect(result.received).toBe('expired');
     expect(result.outage.n).toBeGreaterThan(30);
     expect(result.queuedAhead).toBeGreaterThan(0);
     expect(result.resumedMs).toBeGreaterThan(0);
     expect(result.heartbeatMissed).toBe(true);
     expect(result.maxPacket).toBeLessThanOrEqual(256*1024);
     expect(result.final.held).toBe(2);
   }
 });else if(env.WP5_SUITE==='scale')it('measures hybrid disabled and enabled on identical physical stock writers',async()=>{
   const size=async(db:any)=>Number((await db.query('select pg_database_size(current_database()) n')).rows[0].n);
   const measure=async(n:number)=>{
     const times:number[]=[];
     for(let i=0;i<n;i++){
       const begin=performance.now();await sale();times.push(+(performance.now()-begin).toFixed(1));
     }
     times.sort((a,b)=>a-b);
     return {n,median:times[Math.floor(n/2)],p95:times[Math.ceil(.95*n)-1],max:times[n-1]};
   };
   const queue=async()=>+(await q("select (select count(*) from hybrid.pending)+(select count(*) from hybrid.events where direction='out' and not acked) n"))[0].n;
   async function drain(count:number){
     const start=performance.now();
     let peak=await queue(),ticks=0,longest=0;
     do{
       const then=performance.now();await sync();ticks++;
       longest=Math.max(longest,performance.now()-then);
       peak=Math.max(peak,await queue());
       const [r]=(await host.query(`select current_inventory, jsonb_array_length(items) n,octet_length(items::text) bytes,
         extract(epoch from now()-checked)*1000 age from hybrid.catalogue where tenant=$1`,[mode])).rows;
       if(r?.current_inventory&&r.n===count&&!(await queue())){
         return {ticks,peak,bytes:r.bytes,age:Math.ceil(+r.age),elapsed:Math.ceil(performance.now()-start),maxTick:Math.ceil(longest)};
       }
     }while(ticks<80);
     throw Error('catalogue never current');
   }
   await purchase(S.procurement,shop,[{productId:sku,qty:200,cost:60}]);
   for(const count of [500,5000]){
     const tenant=shop.tenantId;
     await q(`INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price)
        SELECT $1,'load-'||i,'Pantry item '||i,'pcs','item-'||i,'fresh',180,60 FROM generate_series($2::int,$3::int) i`,tenant,count===500?1:498,count-3);
     await q(`INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand)
        SELECT $1,$2,id,12 FROM shop_products WHERE tenant_id=$1 AND id LIKE 'load-%' ON CONFLICT DO NOTHING`,tenant,shop.warehouseId);
     await q('delete from hybrid.mapping');
     const disabled={idle:await measure(3),burst:await measure(12),outage:await measure(6),catchup:await measure(4)};
     expect(await queue()).toBe(0);
     await mapLocalBranch(local,s,tenant,branch);
     const start=await size(local),hostStart=await size(host);
     const initial=await drain(count);
     const idle=await drain(count);
     const quiet=await measure(3);
     const [sales,burst]=await Promise.all([measure(12),drain(count)]);
     const settled=await drain(count);
     const original=remote.send.bind(remote);
     remote.send=async()=>{throw Error('synthetic link down')};
     await expect(bridge().once()).rejects.toThrow();
     const outage=await measure(6),backlog=await queue();
     offset=61000;expect((await read()).ordering).toBe(false);offset=0;
     remote.send=original;
     const [resumed,catchup]=await Promise.all([measure(4),drain(count)]);
     const final=await drain(count);
     expect((await read()).ordering).toBe(true);
     expect(+card(await read()).available).toBe((await stock()).physical-3);
     log('scale',{count,disabled,enabled:{quiet,sales,outage,resumed},initial,idle,burst,settled,backlog,catchup,final,
       localGrowth:await size(local)-start,hostGrowth:await size(host)-hostStart});
   }
 });
 else {
 it('posts idempotently and preserves unrelated stock through interruption and cancellation',async()=>{
   const d=await draft('3');
   await Promise.all([send(d),send(d)]);
   expect((await call('/orders',{...d,cart:randomUUID()})).status).toBe(409);
   const receipt=await call('/orders',{...d,id:randomUUID()});
   expect(receipt.status).toBe(202);
   expect((await receipt.json()).id).toBe(d.id);
   expect((await call('/orders',{...d,id:randomUUID(),lines:[{...d.lines[0],qty:'1'}]})).status).toBe(409);
   expect((await list(bob))).toHaveLength(0);
   expect((await cancel(d.id,bob)).status).toBe(409);
   expect((await staff('',undefined,1,cash)).status).toBe(403);
   expect((await list())[0].state).toBe('pending');
   await sync();expect(await stock()).toEqual({physical:12,held:5});
   await sync();expect(card(await read()).available).toBe('6');
   offset=31000;expect((await read()).ordering).toBe(false);
   await sale();offset=0;await sync();
   expect(card(await read()).available).toBe('5');
   await cancel(d.id);await cancel(d.id);
   await twice();
   expect(card(await read()).available).toBe('8');
   expect(await stock()).toEqual({physical:11,held:2});
   log('reconciled',{id:d.id,stock:await stock(),online:'9 > 6 > 5 > 8',history:await q('select version,state from hybrid.transitions where id=$1 order by version',d.id)});
   await assertBooks(S.db,shop.tenantId);
 });
 it('enforces eligibility, hours, ownership, limits, bundle components and pack quantities',async()=>{
   const t=Date.parse('2026-12-16T20:00:00Z'),o={now:()=>t,schedule:{...rules.schedule,weekly:{4:{order:[[60,70]],delivery:[[60,90]]}}}};
   expect(open(o)).toBe(true);
   expect(open({...o,now:()=>t+600000})).toBe(false);
   expect(open({...o,schedule:{...o.schedule,holidays:['2026-12-17']}})).toBe(false);
   const d=await draft();
   for(const [key,v,status] of [['','1',401],[alice,'0',426]] as const)expect((await call('/orders',d,key,v)).status).toBe(status);
   live=false;expect((await call('/orders',d)).status).toBe(409);live=true;
   rules.schedule.closures=[[0,4e12]];expect((await call('/orders',d)).status).toBe(409);rules.schedule.closures=[];
   for(const bad of [await draft('4'),await draft('1.1',rice),await draft('2',sku,[['deal-duo','1']]),{...d,substitute:true}])
     expect((await call('/orders',bad)).status).toBe(409);
   const all=await draft('1',sku,[['deal-duo','1'],[rice,'1.5'],[tea,'1']]);
   await send(all);
   await sync([1]);await sync([1]);
   const holds=await q('select product,quantity::float qty from hybrid.holds where id=$1 order by product',all.id);
   expect(holds).toEqual([{product:rice,qty:1.5},{product:sku,qty:3},{product:tea,qty:6}]);
   const saved=await row(all.id);
   expect(saved.request.quote.subtotal).toBe(189000);
   log('bundle',{holds,minorUnits:saved.request.quote.subtotal});
   expect((await staff(all.id,'substitute')).status).toBe(409);
   expect((await staff(all.id,'decline',1,cash)).status).toBe(403);
   rules.authorize=(await import('../hybrid/runtime.js')).orderOperatorAccess([shop.cashier]);
   try{
     if(network){
       const bad={...cash,'x-myshop-device-token':'invalid'};
       expect([401,403]).toContain((await staff(all.id,'decline',1,bad)).status);
     }
     expect((await staff(all.id,'decline',1,cash)).status).toBe(200);
   }finally{delete rules.authorize}
   await twice();
   expect((await stock()).held).toBe(2);
   expect((await stock(tea)).held).toBe(0);
   expect((await stock(rice)).held).toBe(0);
   expect((await reader.query('select tenant from hybrid.site')).rows).toHaveLength(0);
   await expect(reader.query('select * from hybrid.orders')).rejects.toThrow();
   expect((await scoped(cloud,{tenant:'other',branch:'east',installation:'none'},async c=>(await c.query('select * from hybrid.orders')).rows))).toHaveLength(0);
 });
 it('rejects changed terms, category withdrawal and ambiguous mapping without partial holds',async()=>{
   const original=await draft();
   await product({price:201});await sync();
   expect((await call('/orders',original)).status).toBe(409);
   const newer=await draft();await send(newer);await twice();
   await product({price:202});expect((await staff(newer.id,'accept')).status).toBe(200);
   expect((await row(newer.id)).state).toBe('changed');
   expect((await stock()).held).toBe(2);
   await twice();
   for(const change of ['warehouse','category','closed']){
     const d=await draft('1',rice,[[sku,'1']]);await send(d);
     if(change==='warehouse')rules.warehouse=branch;
     if(change==='category')await update({action:'category',id:'fresh',enabled:false});
     if(change==='closed')rules.schedule.closures=[[0,4e12]];
     await twice();
     expect(['changed','declined']).toContain((await row(d.id)).state);
     expect(await q('select from hybrid.holds where id=$1',d.id)).toHaveLength(0);
     if(change==='warehouse')expect((await (await staff()).json()).warning).toMatch(/warehouse/);
     rules.warehouse=shop.warehouseId;rules.schedule.closures=[];
     await update({action:'category',id:'fresh',enabled:true});await twice();
   }
   await product({price:190,maximum:3});await twice();
 });
 it('replays lost acknowledgements and duplicate operations, fences staff versions and reviews cancellation',async()=>{
   const before=await figures(S.db,shop),counts=await rowCounts(S.db,shop.tenantId);
   const d=await draft();await send(d);
   const request=(await host.query('select request from hybrid.orders where id=$1',[d.id])).rows[0].request;
   await scoped(cloud,s,c=>enqueue(c,s,'host',{operation:'retry-'+d.id,kind:'intent',payload:proof({action:'submit',id:d.id,customer:'Alice',request})}));
   await sync();await send(d);
   expect((await stock()).held).toBe(3);
   const original=remote.send.bind(remote);
   remote.send=async(method:string,data:any,signal:any)=>{
     const r=await original(method,data,signal);
     if(r.packet)throw Error('lost ACK');
     return r;
   };
   await expect(bridge().once()).rejects.toThrow();
   remote.send=original;
   // Drop the gateway, its registry and the connector instance after hosted commit.
   await new Promise<void>(done=>server.api.close(()=>done()));
   const reopened=await lab.role('group_a_old','hybrid_worker');
   server=await lab.listen(reopened,exchange(outcome,[2,1],{...hostExtension(receiver(storage)),orders:true}));
   remote=server.remote(s,network?'c':'b');
   expect(await bridge([2,1],await lab.role(home,'hybrid_worker')).once()).toBe('synchronized');
   await twice();
   expect((await list()).filter((x:any)=>x.id===d.id)).toHaveLength(1);
   expect((await stock()).held).toBe(3);
   const results=await Promise.all([staff(d.id,'accept'),staff(d.id,'accept')]);
   expect(results.map(r=>r.status).sort()).toEqual([200,409]);
   clock=Date.now()+ttl*2;await expire({...rules});clock=undefined;
   expect((await row(d.id)).state).toBe('accepted');
   expect((await stock()).held).toBe(3);
   expect(await figures(S.db,shop)).toEqual(before);
   expect(await rowCounts(S.db,shop.tenantId)).toEqual(counts);
   await twice();await cancel(d.id);
   expect((await list())[0].requested).toBe(true);
   await twice();expect((await row(d.id)).state).toBe('review');
   expect((await stock()).held).toBe(3);
   expect((await staff(d.id,'release',3)).status).toBe(200);
   expect((await staff(d.id,'release',3)).status).toBe(409);
   await twice();expect((await stock()).held).toBe(2);
   log('accepted without posting',{id:d.id,before,counts,history:await q('select version,state from hybrid.transitions where id=$1 order by version',d.id)});
 });
 it('expires after restart and resolves cancellation and expiry races against the stored deadline',async()=>{
   const d=await draft();await send(d);await cancel(d.id);
   await twice();expect((await row(d.id)).state).toBe('cancelled');
   const e=await draft();await send(e);await twice();
   clock=+(await row(e.id)).expires-1;expect(await expire(rules)).toBe(0);
   clock++;await Promise.allSettled([act(rules,e.id,1,'accept',shop.owner),expire({...rules})]);
   expect((await row(e.id)).state).toBe('expired');
   clock=undefined;await twice();
   const f=await draft();await send(f);await twice();
   clock=+(await row(f.id)).expires+60000;
   const stop=new AbortController(),loop=expiryLoop({...rules},stop.signal,err=>{throw err});
   for(let i=0;i<50&&(await row(f.id)).state==='awaiting';i++)await new Promise(r=>setTimeout(r,20));
   stop.abort();await loop;clock=undefined;
   expect((await row(f.id)).state).toBe('expired');
   await twice();
   const g=await draft();await send(g);await twice();await cancel(g.id);
   await Promise.all([staff(g.id,'accept'),sync()]);await twice();
   const last=await row(g.id);
   expect(['review','cancelled']).toContain(last.state);
   if(last.state==='review')await staff(g.id,'release',last.version);
   await twice();expect((await stock()).held).toBe(2);
 });
 it('serializes final unit claims at the physical writer and permits unreserved safety sales',async()=>{
   await product({visible:true,safety:0},extra);await twice();
   const a=await draft('1',extra),b=await draft('1',extra);
   await Promise.all([send(a),send(b,bob)]);await twice();
   const pair=await Promise.all([row(a.id),row(b.id)]);
   expect(pair.map(i=>i.state).sort()).toEqual(['awaiting','declined']);
   const winner=pair.find(i=>i.state==='awaiting');
   await expect(sale(extra)).rejects.toThrow();
   expect((await staff(winner.id,'accept')).status).toBe(200);
   expect((await row(winner.id)).state).toBe('accepted');
   await twice();await cancel(winner.id,winner.id===a.id?alice:bob);await twice();
   await staff(winner.id,'release',3);await twice();
   const d=await draft('1',extra);await send(d);
   const barrier=await local.connect();
   await barrier.query('BEGIN');
   await barrier.query('SELECT FROM shop_inventory WHERE product_id=$1 FOR UPDATE',[extra]);
   const racing=Promise.allSettled([sync(),sale(extra)]);
   let waiting=0;
   try{
     for(let i=0;i<120&&waiting<2;i++){
       waiting=+(await q("SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"))[0].n;
       await new Promise(r=>setTimeout(r,12));
     }
   }finally{await barrier.query('COMMIT');barrier.release()}
   const [tick,physical]=await racing;
   expect(waiting).toBeGreaterThanOrEqual(2);
   if(tick.status==='rejected')throw tick.reason;
   expect(tick.status).toBe('fulfilled');
   const localOrder=await row(d.id);
   expect(Number(physical.status==='fulfilled')+Number(localOrder.state==='awaiting')).toBe(1);
   log('last unit',{waiting,physical:physical.status,online:localOrder.state,stock:await stock(extra)});
   if(localOrder.state==='awaiting')await staff(d.id,'decline');
   else await purchase(S.procurement,shop,[{productId:extra,qty:1,cost:60}]);
   await product({visible:true,safety:1},extra);await twice();
   expect(card(await read(),extra).available).toBe('0');
   expect((await call('/orders',await draft('1',extra))).status).toBe(409);
   await sale(extra);await product({visible:false},extra);await twice();
   await assertBooks(S.db,shop.tenantId);
 });
 it('keeps the admission clocks independent and rolls back a mid-order failure before retry',async()=>{
   const t=100000;
   const health={status:'active',current_inventory:true,last_ok:new Date(t-29999),checked:new Date(t-59999)};
   expect(readiness(health,t).reason).toBe('current');
   expect(readiness(health,t+1).reason).toBe('disconnected');
   expect(readiness({...health,last_ok:new Date(t)},t+1).reason).toBe('stale');
   await sync();
   const d=await draft('1',rice,[[sku,'2']]);
   await send(d);
   await q(`CREATE FUNCTION public.interrupt_hold() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.product='same-product' THEN RAISE EXCEPTION 'simulated write failure'; END IF; RETURN NEW; END $$`);
   await q('CREATE TRIGGER fail_second BEFORE INSERT ON hybrid.holds FOR EACH ROW EXECUTE FUNCTION public.interrupt_hold()');
   try{await expect(bridge().once()).rejects.toThrow(/simulated write failure/)}
   finally{await q('DROP TRIGGER fail_second ON hybrid.holds')}
   expect(await row(d.id)).toBeUndefined();
   expect((await stock(rice)).held).toBe(0);
   expect((await stock()).held).toBe(2);
   expect((await list())[0].state).toBe('pending');
   await twice();
   expect((await stock(rice)).held).toBe(1);
   expect((await stock()).held).toBe(4);
   await cancel(d.id);await twice();
   expect((await stock()).held).toBe(2);
   expect((await stock(rice)).held).toBe(0);
 });
 it('navigates the installed-style POS and customer PWA in loopback Chromium',async()=>{
   const evidence=resolve('../docs/hybrid-wp05/evidence');
   mkdirSync(evidence,{recursive:true});
   const shot=async(p:any,name:string)=>p.screenshot({path:join(evidence,mode+'-'+name+'.png'),fullPage:true});
   const {chromium}=createRequire(import.meta.url)('playwright');
   browser=await chromium.launch({executablePath:env.CHROMIUM_PATH,headless:true,args:[
     '--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
   const context=async(width:number,desktop=false,persistent=false)=>{
     const opts={viewport:{width,height:desktop?960:852},serviceWorkers:'allow',
       extraHTTPHeaders:desktop&&network?{'x-myshop-device-id':headers['x-myshop-device-id']}:{}};
     const ctx=persistent?await chromium.launchPersistentContext(path('customer-profile'),{...opts,
       executablePath:env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run',
       '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']}):await browser.newContext(opts);
     await ctx.route('**/*',(r:any)=>[base,origin].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
     ctx.setDefaultTimeout(9500);
     return ctx;
   };
   const pc=await context(1500,true),pos=await pc.newPage();
   let page:any;
   try{
     await pos.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch);
     await pos.fill('#login-username','owner-'+shop.tenantId);await pos.fill('#login-password',PASSWORD);
     await pos.press('#login-password','Enter');
     const click=(p:any,t:string)=>p.getByText(t,{exact:true}).first().click();
     await pos.getByText('Order Center',{exact:true}).first().waitFor();
     await shot(pos,'home');
     await pos.locator('a[href="/inventory"]').first().click();
     await click(pos,'Online catalogue');
     await pos.fill('input[placeholder="Find a product"]','Garden milk');
     await pos.getByAltText('Current storefront thumbnail').waitFor();
     await pos.fill('input[name="maximum"]','4');
     await Promise.all([pos.waitForResponse((r:any)=>r.url().endsWith('/publication')&&r.request().method()==='PUT'&&r.ok()),click(pos,'Save product')]);
     await pos.reload();
     await click(pos,'Online catalogue');
     await pos.fill('input[placeholder="Find a product"]','Garden milk');
     await pos.getByAltText('Current storefront thumbnail').waitFor();
     expect(await pos.inputValue('input[name="maximum"]')).toBe('4');
     await shot(pos,'saved');
     await click(pos,'Close');await click(pos,'Order Center');
     await pos.getByRole('searchbox').last().waitFor();
     await twice();
     const url=origin+'/'+mode;
     const cold=await context(390);await cold.setOffline(true);
     const empty=await cold.newPage();
     await expect(empty.goto(url,{timeout:5000})).rejects.toThrow();
     await cold.close();
     // Existing PWA and service worker. Only the identity responses here are fixtures.
     // The combined delivery journey runs the actual Cloud identity and bridge.
     const profile=async()=>{
       const ctx=await context(390,false,true);
       await ctx.route('**/api/mobile/**',(r:any)=>{
         const u=new URL(r.request().url());
         if(u.origin!==origin)return r.abort();
         if(u.pathname==='/api/mobile/'+mode+'/info')return r.fulfill({json:{shop:{id:shop.tenantId,slug:mode,name:'Market',fulfillment:'hybrid'},settings:{delivery_fee:0}}});
         if(u.pathname.endsWith('/auth/login'))return r.fulfill({json:{token:carla,tenantId:shop.tenantId,customerId:'Carla',name:'Carla',phone:'03000000001'}});
         return r.fulfill({status:404,json:{error:'No native order route'}});
       });
       return ctx;
     };
     let phone=await profile();
     page=await phone.newPage();
     const see=(t:string)=>page.getByText(t,{exact:false}).first().waitFor();
     const visit=async(path:string)=>{
       await page.goto(url+path);await page.waitForTimeout(450);
       const skip=page.getByText('Skip for now',{exact:true});
       if(await skip.count())await skip.first().click();
     };
     await visit('/login');
     await page.fill('input[type=tel]','03000000001');await page.fill('input[type=password]','1234');
     await page.click('button.btn-primary');await page.waitForURL((u:URL)=>!u.pathname.endsWith('/login'));
     await page.waitForFunction(async()=>(await navigator.serviceWorker.ready).active?.state==='activated');
     await visit('/products?brandIds%5B%5D=brand-'+mode);
     await see('Garden milk');expect(await page.getByText('Basmati rice',{exact:true}).count()).toBe(0);
     await shot(page,'brand');
     for(const [id,n] of [[sku,1],[rice,2]] as const){
       await visit('/products/'+id);
       for(let i=0;i<n;i++)await page.locator('.pdp-sticky-bar').getByLabel('Increase quantity').click();
       await page.locator('.pdp-sticky-bar__cta').click();await page.waitForTimeout(450);
     }
     await visit('/cart');await see('Garden milk');await see('Basmati rice');await see('1.5');
     await shot(page,'cart');
     expect(await list(carla)).toHaveLength(0);
     await phone.close();
     phone=await profile();await phone.setOffline(true);page=await phone.newPage();
     await page.goto(url+'/cart',{waitUntil:'domcontentloaded'});await see('Basmati rice');await see('1.5');
     await shot(page,'device');await phone.setOffline(false);
     offset=31000;
     await page.getByRole('button',{name:/Proceed to Checkout/i}).click();
     await see('Online ordering is temporarily unavailable');
     const submit=page.getByRole('button',{name:/Place Order/i});
     expect(await submit.isDisabled()).toBe(true);
     await shot(page,'stale');expect(await list(carla)).toHaveLength(0);
     offset=0;await twice();await page.reload();
     await page.locator('textarea').first().fill('Synthetic address 01');
     const before=await stock();
     const [submitted]=await Promise.all([page.waitForResponse((r:any)=>r.request().method()==='POST'&&r.url().endsWith('/orders')),submit.click()]);
     expect(submitted.status()).toBe(202);
     const receipt=(await list(carla))[0];
     expect(receipt.state).toBe('pending');
     await visit('/orders/'+receipt.id);await see('Checking with the shop');await shot(page,'receipt');
     offset=31000;
   const transaction={saleNumber:'SALE-05-'+mode,subtotal:180,taxTotal:0,discountTotal:0,grandTotal:180,totalPaid:180,changeDue:0,
     paymentMethod:'Cash',paymentDetails:[{method:'Cash',amount:180,bankAccountId:shop.cashId}],terminalId:till,branchId:branch,
     items:[{productId:sku,quantity:1,unitPrice:180,taxAmount:0,discountAmount:0,subtotal:180}]};
   const post=()=>fetch(base+'/api/shop/sales',{method:'POST',headers:cash,body:proof(transaction)});
     const completed=await post();
     expect([200,201]).toContain(completed.status);
     expect((await q('select id from shop_sales where sale_number=$1',transaction.saleNumber))).toHaveLength(1);
     expect((await stock()).held).toBe(before.held);
     await see('Checking with the shop');
     await shot(page,'pending');
     offset=0;await sync();
     expect((await stock()).held).toBe(before.held+2);
     expect((await stock(rice)).held).toBe(1.5);
     await sync();await see('Waiting for shop acceptance');
     await pos.locator('[data-queue-id="'+receipt.id+'"]').click();
     const order=pos.locator('[data-order="'+receipt.id+'"]');
     await order.getByText('Awaiting acceptance').waitFor();
     await shot(pos,'waiting');
     const balances=await figures(S.db,shop);
     await order.getByText('Accept order').click();
     await order.getByText('Confirmed').waitFor();
     await shot(pos,'accepted');
     await twice();
     await see('Confirmed');
     expect(await figures(S.db,shop)).toEqual(balances);
     await shot(page,'confirmed');
     expect((await list(carla)).map((x:any)=>x.id)).toEqual([receipt.id]);
     log('browser',{base,url,serviceWorker:await page.evaluate(()=>navigator.serviceWorker.controller?.scriptURL),
       id:receipt.id,history:(await host.query('select state,version from hybrid.transitions where id=$1 order by version',[receipt.id])).rows,
       before,after:await stock(),rice:await stock(rice)});
     page.on('dialog',(d:any)=>d.accept());
     const install=page.getByText('Install oBo stores',{exact:true});
     if(await install.isVisible())await page.getByText('✕',{exact:true}).last().click();
     await page.getByRole('button',{name:'Cancel Order'}).click();await see('Cancellation pending');await twice();
     await order.getByText('Approve cancellation').click();await order.getByText('Cancelled').waitFor();
     await twice();await see('Cancelled');
     expect((await stock()).held).toBe(before.held);
     expect((await stock(rice)).held).toBe(0);
     await visit('/cart');expect(await page.getByText('Basmati rice').count()).toBe(0);
     // R1/R2 recovery through the maintained checkout. Keep the separate cart and original order.
     await visit('/products/'+sku);await page.locator('.pdp-sticky-bar__cta').click();await page.waitForTimeout(450);
     await visit('/cart');await page.getByRole('button',{name:/Proceed to Checkout/i}).click();
     await page.locator('textarea').first().fill('Synthetic address 01');
     let attempts=0;
     const tooLarge=async(r:any)=>{
       if(r.request().method()!=='POST')return r.continue();
       attempts++;return r.fulfill({status:413,json:{reason:'packet too large'}});
     };
     const endpoint='**/api/store/'+mode+'/orders';
     await page.route(endpoint,tooLarge);
     await submit.click();await see('Order too large');expect(attempts).toBe(1);
     await page.reload();await page.locator('textarea').first().fill('Synthetic address 01');
     await submit.click();await see('Order too large');expect(attempts).toBe(1);
     await page.unroute(endpoint,tooLarge);
     await visit('/cart');await see('Garden milk');await shot(page,'retained');
     // The existing published bundle is added to this separate cart. A revised order must not consume it.
     await visit('/offers/deal-duo');await page.getByRole('button',{name:/Add offer to cart/}).click();
     await page.waitForTimeout(450);await visit('/cart');await see('Garden milk');
     await page.getByRole('button',{name:/Proceed to Checkout/i}).click();
     await page.locator('textarea').first().fill('Synthetic address 01');
     const [offerReply]=await Promise.all([page.waitForResponse((r:any)=>r.request().method()==='POST'&&r.url().endsWith('/orders')),submit.click()]);
     expect(offerReply.status()).toBe(202);
     const offerId=(await offerReply.json()).id;
     expect((await list(carla)).find((o:any)=>o.id===offerId).items.some((i:any)=>i.id==='deal-duo')).toBe(true);
     headers.authorization='Bearer '+(await q('SELECT token FROM user_sessions WHERE tenant_id=$1 AND user_id=$2',shop.tenantId,shop.owner))[0].token;
     await product({price:202,maximum:4});await twice();
     await visit('/products/'+rice);await page.locator('.pdp-sticky-bar__cta').click();await page.waitForTimeout(450);
     await visit('/orders/'+offerId);
     await page.getByText('Review revised order').click();
     await page.waitForURL((u:URL)=>u.pathname.includes('/orders/')&&!u.pathname.endsWith(offerId));
     await twice();await visit('/cart');await see('Basmati rice');await shot(page,'separate');
     const children=(await list(carla)).filter((o:any)=>o.replaces===offerId);
     expect(children).toHaveLength(1);
     await visit('/orders/'+offerId);await see('Garden milk');
     expect(await page.getByText('Review revised order').count()).toBe(0);
     await call('/orders/'+children[0].id+'/cancel',{},carla);await twice();
     await product({price:190,maximum:4});await twice();
     await assertBooks(S.db,shop.tenantId);
   }catch(e){
     for(const p of [pos,page])if(p&&!p.isClosed())console.log('SCREEN5',p.url(),(await p.locator('body').innerText()).slice(0,970).replaceAll(carla,'[redacted]').replaceAll(alice,'[redacted]').replaceAll(bob,'[redacted]'));
     throw e;
   }finally{if(page&&!page.isClosed())await page.context().close()}
 });
 it('enforces entitlement at local intake, blocks old peers and persists pause across connector restart',async()=>{
   const dump=path('.before');
   run('pg_dump','-Fc','-f',dump,'-d',home);
   const d=await draft();await send(d);
   live=false;await twice();
   expect((await row(d.id)).state).toBe('declined');live=true;
   const old=new Connector({pool:worker,env:opt,remote,readEpoch:lab.epoch,versions:[1],catalogue:sender(worker,s,volume)});
   await old.once();expect((await read()).ordering).toBe(false);
   await sync();
   await control.change(s,'pause',1);await twice();
   expect((await read()).reason).toBe('paused');
   expect((await call('/orders',await draft())).status).toBe(409);
   await control.change(s,'resume',1);await twice();
   const other=await (await call('/orders',undefined,bob,'1','other')).json();
   expect(other.orders).toHaveLength(0);
   const copy=home+'backup';
   run('createdb',copy);run('pg_restore','--exit-on-error','-d',copy,dump);
   const restored=bridge([2],await lab.role(copy,'hybrid_worker'));
   expect(await restored.once()).toBe('review');
   expect((await read()).reason).toBe('recovering');
   expect((await call('/orders',await draft())).status).toBe(409);
 });
 }
});
