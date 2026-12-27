import {beforeAll,afterAll,it,expect,describe,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {cpSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {execFileSync,spawn} from 'node:child_process';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import express from 'express';
import {createShop,services,purchase,assertBooks} from '../services/corrections/test/kit.js';
import {figures,terminal,sellLines,returnLines} from '../services/corrections/test/saleKit.js';
import {Control} from '../hybrid/registry.js';
import {enroll} from '../hybrid/enroll.js';
import {mapLocalBranch,capture} from '../hybrid/capture.js';
import {migrateFoundation} from '../hybrid/migrate.js';
import {install,scoped,digest} from '../hybrid/store.js';
import {queues,revision2} from '../hybrid/queue.js';
import {migrateCatalogue,shopCatalogue,hostCatalogue} from '../hybrid/catalogueSchema.js';
import {Connector,exchange} from '../hybrid/connector.js';
import {hostExtension,readiness,prepare} from '../hybrid/catalogueSync.js';
import {PrivateVolume,localUpload,sender,receiver,gatewayRead,verifyVolume} from '../hybrid/media.js';
import {priceChannelBundle} from '../services/offerPricing.js';

const env=process.env,mode=env.MYSHOP_EDITION!,network=mode==='network';
const home='group_a_'+mode,dir=env.GA_TLS_DIR!;
const s={tenant:mode,branch:'east',installation:'pc-'+mode};
const opt={MYSHOP_EDITION:mode,MYSHOP_MODE:network?'network-main':'simple',MYSHOP_HYBRID_ENABLED:'true'};
const path=(file:string)=>join(dir,mode+file);
const run=(bin:string,...args:string[])=>execFileSync(bin,args,{windowsHide:true});
const proof=(v:any)=>JSON.stringify(v);

describe.skipIf(env.GA_PHASE!=='4')('WP04 '+mode,()=>{
 let lab:any,b:any,browser:any,local:any,host:any,editor:any,worker:any,reader:any,admin:any,control:any,
  server:any,remote:any,shop:any,S:any,api:any,web:any,origin:string,base:string,headers:any,cash:any,
  till:string,branch:string,offset=0,cloud:any,volume:PrivateVolume,storage:PrivateVolume,fail=false,uploads=0;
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
 const bridge=(versions=[2,1],pool=worker)=>new Connector({pool,env:opt,remote,readEpoch:lab.epoch,versions,catalogue:sender(pool,s,volume)});
 const sync=async(versions=[2,1])=>{expect(await bridge(versions).once()).toBe('synchronized')};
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
 beforeAll(async()=>{
   lab=await import('./helpers.mjs');b=await import('./browser.mjs');
   local=await lab.database(home);host=await lab.database('group_a_old');
   Object.assign(env,opt,{JWT_SECRET:randomUUID(),DATABASE_URL:'postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+home});
   S=await services();
   if(!network){
     expect(env.PGPASSWORD).toMatch(/^[a-f0-9]{32}$/);
     for(const role of ['hybrid_editor','hybrid_reader'])await host.query("CREATE ROLE "+role+" LOGIN NOBYPASSRLS PASSWORD '"+env.PGPASSWORD+"'");
     await migrateFoundation(local,'shop');
     await migrateFoundation(host,'host');
     for(const [db,side,plan,count] of [[local,'shop',[queues,revision2,capture,shopCatalogue],4],[host,'host',[queues,revision2,hostCatalogue],3]] as const){
       await expect(install(db,side,[...plan,'SELECT 1/0'])).rejects.toThrow(/division/);
       expect((await db.query('SELECT * FROM hybrid.history')).rows).toHaveLength(count);
     }
   }
   for(let n=0;n<2;n++){
     await migrateCatalogue(local,'shop');await migrateCatalogue(host,'host');
   }
   editor=await lab.role(home,'hybrid_editor');worker=await lab.role(home,'hybrid_worker');
   reader=await lab.role('group_a_old','hybrid_reader');cloud=await lab.role('group_a_old','hybrid_worker');
   admin=new Control(await lab.role('group_a_old','hybrid_control'),lab.owner);
   const ctl=await lab.role(home,'hybrid_control');
   control=new Control(ctl,lab.owner);
   volume=new PrivateVolume(path('originals'));storage=new PrivateVolume(path('volume'));
   const transfer=receiver(storage);
   server=await lab.listen(cloud,exchange(undefined,[2,1],hostExtension(async(c,binding,data)=>{
     uploads++;if(fail)throw Error('interrupted');return transfer(c,binding,data);
   })));
   remote=server.remote(s,network?'c':'b');
   await enroll(ctl,opt,remote,lab.owner,await admin.approve(s,remote.fingerprint),lab.epoch);
   shop=await createShop(S.db,'public');
   till=await terminal(S.db,shop);
   await S.shifts.startShift(shop.tenantId,shop.cashier,till,0);
   branch=(await q('SELECT branch_id FROM shop_terminals WHERE id=$1',till))[0].branch_id;
   // Match the native sales-return convention so the return goes to the same designated warehouse.
   await q('UPDATE shop_warehouses SET id=$1 WHERE id=$2',branch,shop.warehouseId);
   shop.warehouseId=branch;
   await mapLocalBranch(local,s,shop.tenantId,branch);
   await admin.change(s,'resume',1);await control.change(s,'resume',1);
   const session=async(userId:string,role:string,terminalId:string|null)=>{
     const token=jwt.sign({userId,role,tenantId:shop.tenantId},env.JWT_SECRET!,{expiresIn:'1h'});
     await q("INSERT INTO user_sessions(id,user_id,tenant_id,token,expires_at,pos_terminal_id) VALUES($1,$2,$3,$4,now()+interval '1 hour',$5)",randomUUID(),userId,shop.tenantId,token,terminalId);
     return {authorization:'Bearer '+token,'content-type':'application/json','x-branch-id':branch};
   };
   headers=await session(shop.owner,'admin',null);cash=await session(shop.cashier,'pos_cashier',network?till:null);
   if(network){
     const main=randomUUID(),device=randomUUID(),token=randomUUID();
     await q("INSERT INTO shop_terminals(tenant_id,branch_id,name,code,device_id) VALUES($1,$2,'Main PC','T-MAIN-01',$3)",shop.tenantId,branch,main);
     await q('UPDATE shop_terminals SET device_id=$1,device_token_hash=$2 WHERE id=$3',device,digest(token),till);
     headers['x-myshop-device-id']=main;
     Object.assign(cash,{'x-myshop-device-id':device,'x-myshop-device-token':token});
   }
   const {createApp}=await import('../api/app.js');
   const app=createApp({editor,binding:s,upload:localUpload(volume)});
   const wrap=express();b.ownerHarness(wrap);wrap.use(app);
   [api,base]=await listen(wrap);
   // Load an independent cloud edition router, as in a separate hosted process.
   vi.resetModules();env.MYSHOP_EDITION='cloud';delete env.MYSHOP_MODE;
   const {storefront}=await import('../hybrid/storefront.js');
   const directory=new Map([[mode,{binding:s,name:network?'Market Lane':'Grove Market'}]]);
   if(network)directory.set('simple',{binding:{tenant:'simple',branch:'east',installation:'pc-simple'},name:'Grove Market'});
   // Each synthetic shop owns a different immutable volume. Route the read
   // using the server directory binding, never an object ID or a browser hint.
   const primary=gatewayRead(storage),simpleMedia=network?gatewayRead(new PrivateVolume(join(dir,'simplevolume'))):primary;
   const store=express(),gateway=storefront(reader,directory,(c,binding,id)=>
     (binding.tenant==='simple'?simpleMedia:primary)(c,binding,id),()=>Date.now()+offset);
   Object.assign(env,opt);
   // Catalogue-only lab supplies shop discovery and identity. Products and media
   // come from the live scoped gateway. Native writes are never enabled here.
   store.get('/api/mobile/:slug/info',(req,res)=>{
     const slug=req.params.slug,entry=directory.get(slug);
     if(!entry){res.sendStatus(404);return}
     res.json({shop:{id:slug,slug,name:entry.name,fulfillment:'hybrid'},settings:{delivery_fee:0}});
   });
   store.post('/api/mobile/auth/login',(_req,res)=>{
     res.json({customerId:'tenant-buyer',token:'synthetic',name:'Pat',phone:'03000000001',tenantId:mode});
   });
   store.use(gateway);
   const dist=resolve('../mobile/dist');
   store.use(express.static(dist));store.use((_req,res)=>res.sendFile(join(dist,'index.html')));
   [web,origin]=await listen(store);
   browser=await b.start();
 });
 afterAll(async()=>{
   await browser?.close();api?.close();web?.close();server?.api.close();
   await S?.db.close();await lab?.shutdown();
 });

 const visit=async(p:any,path:string,slug=mode)=>{
   await p.goto(origin+'/'+slug+path);
   await p.waitForTimeout(450);
   const skip=p.getByText('Skip for now',{exact:true});
   if(await skip.isVisible())await skip.click();
   if(await p.getByText('Install oBo stores',{exact:true}).isVisible())await p.getByText('✕',{exact:true}).last().click();
 };
 const showMilk=async(p:any,slug=mode)=>{
   const payload=p.waitForResponse((r:any)=>r.url()===origin+'/api/store/'+slug+'/catalogue'&&r.ok());
   await visit(p,'/products/'+sku,slug);
   const data=await (await payload).json();
   const img=p.getByAltText('Garden milk').first();
   await img.waitFor().catch(async(error:any)=>{
     console.log('Scoped image probe',slug,data.reason,data.products.find((x:any)=>x.id===sku)?.name,await p.locator('body').innerText().then((v:string)=>v.slice(0,280)));
     throw error;
   });
   await expect.poll(()=>img.evaluate((el:any)=>el.naturalWidth)).toBeGreaterThan(0);
   // The maintained image helper may decode from a cached blob URL.
   const url=origin+'/api/store/'+slug+'/media/'+data.products.find((x:any)=>x.id===sku).image;
   const image=await p.evaluate(async(url:string)=>{
     const r=await fetch(url,{cache:'no-store'});
     const bytes=async(blob:Blob)=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].join(',');
     const src=(document.querySelector('img[alt="Garden milk"]') as HTMLImageElement).src;
     return r.ok&&await bytes(await r.blob())===await bytes(await (await fetch(src)).blob());
   },url);
   expect(image).toBe(true);
   return data;
 };

 it('times heartbeat and inventory independently, prices only eligible complete bundles',()=>{
   const now=100000;
   const row={status:'active',current_inventory:true,last_ok:new Date(now-29999),checked:new Date(now-59999)};
   expect(readiness(row,now).reason).toBe('current');
   expect(readiness(row,now+1).reason).toBe('disconnected');
   expect(readiness({...row,last_ok:new Date(now)},now+1).reason).toBe('stale');
   expect(readiness({...row,review:true},now).reason).toBe('recovering');
   expect(readiness({...row,paused:true},now).reason).toBe('paused');
   const line={id:sku,unitPrice:100,quantity:1};
   for(const channel of ['pos','online','both'] as const)for(const audience of ['pos','online'] as const){
     const bundle=priceChannelBundle(channel,audience,[line,line],new Map([[sku,5]]),['bundle',null,null,180]);
     expect(bundle).toEqual(channel==='both'||channel===audience?{available:2,finalSubtotal:180,discountFromBase:20}:null);
   }
   expect(priceChannelBundle('online','online',[line,{...line,id:rice}],new Map([[sku,5]]),['bundle',null,null,180])).toBeNull();
 });

 it('uses owner and Main only, preserves exclusions, projects FEFO, decimal increments and pack prices',async()=>{
   expect((await request(undefined,cash)).status).toBe(403);
   expect((await request(undefined,{...headers,'x-branch-id':'not-here'})).status).toBe(403);
   if(network)expect((await request(undefined,{...cash,authorization:headers.authorization})).status).toBe(403);
   const tenant=shop.tenantId;
   await q("INSERT INTO categories(id,tenant_id,type,name) VALUES('fresh',$1,'product','Pantry'),('new',$1,'product','Seasonal')",tenant);
   for(const [id,name,unit,qty] of [[sku,'Garden milk','bottle',12],[tea,'Breakfast tea','box',14],[rice,'Basmati rice','kg',4.75],[extra,'Hidden item','pcs',1]]){
     await q("INSERT INTO shop_products(tenant_id,id,name,unit,sku,category_id,retail_price,cost_price) VALUES($1,$2,$3,$4,$2,'fresh',180,60)",tenant,id,name,unit);
     await purchase(S.procurement,shop,[{productId:id,qty,cost:60}]);
   }
   await q('UPDATE shop_inventory SET quantity_reserved=2 WHERE product_id=$1',sku);
   const other=(await q("INSERT INTO shop_warehouses(tenant_id,name,code) VALUES($1,'Annex','ANNEX') RETURNING id",tenant))[0].id;
   await q("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) VALUES($1,$2,$3,50)",tenant,other,sku);
   expect((await update()).categories.every((x:any)=>!x.enabled)).toBe(true);
   expect((await request({action:'warehouse',warehouse:'invalid'})).status).toBe(422);
   await update({action:'warehouse',warehouse:shop.warehouseId,safety:1});
   await product({visible:false},extra);
   const page=await browser.page(1280,base,headers);
   await page.goto(base+'/operator');
   await page.getByText('Online catalogue').first().click();
   await page.getByLabel('Pantry').click();
   await page.getByText('Listed · 9 available').waitFor();
   await page.close();
   const item=(d:any,id=sku)=>d.products.find((p:any)=>p.id===id);
   const bulk=await update({action:'bulk',enabled:true,ids:[sku,extra]});
   expect(item(bulk,extra).reason).toBe('Explicitly excluded');
   expect(item(bulk,extra).available).toBe('0');
   expect(item(bulk).available).toBe('9');
   expect(item(await product({safety:0})).available).toBe('10');
   expect(item(await product({safety:30})).available).toBe('0');
   expect(item(await product({step:0.5},rice),rice).available).toBe('3.5');
   expect(item(await product({ratio:6},tea),tea)).toMatchObject({available:'1',effective:'1080.00'});
   await q('UPDATE inventory_batches SET expiry_date=current_date-1 WHERE product_id=$1',sku);
   expect(item(await update()).available).toBe('0');
   await q('UPDATE inventory_batches SET expiry_date=current_date+10 WHERE product_id=$1',sku);
   expect(item(await product({price:190,maximum:3}))).toMatchObject({effective:'190.00',available:'9'});
   await q('UPDATE shop_products SET retail_price=200 WHERE id=$1',sku);
   expect(item(await update()).effective).toBe('190.00');
   expect(item(await product()).effective).toBe('200.00');
   await q('UPDATE shop_products SET retail_price=180 WHERE id=$1',sku);
   await product({price:190,maximum:3});
   await sync([1]);
   const data=await read();
   expect(data.reason).toBe('current');
   expect(data.products).toHaveLength(3);
   expect(item(data)).toMatchObject({price:'190.00',available:'9'});
   expect(proof(data)).not.toMatch(/cost|supplier|ledger|tenant|warehouse|cashier|sha"/);
 });


 it('11 keeps bulk visibility selection within the filtered 500 and verifies the boundary on the store',async()=>{
   const tenant=shop.tenantId
   await q(`INSERT INTO shop_products(tenant_id,id,name,sku,category_id,retail_price,cost_price,unit)
     SELECT $1,'scope-'||lpad(n::text,3,'0'),'Boundary '||lpad(n::text,3,'0'),'B-'||lpad(n::text,3,'0'),'new',180,60,'pcs' FROM generate_series(1,501) n`,tenant)
   const lines=Array.from({length:32},(_,i)=>({productId:'scope-'+(470+i),qty:i+2,cost:60}))
   const total=lines.reduce((v,row)=>v+row.qty*row.cost,0)
   const bill=await S.procurement.createPurchaseBill(tenant,{warehouseId:shop.warehouseId,supplierId:shop.vendorId,
     billNumber:'Boundary-11',billDate:new Date().toISOString().slice(0,10),paymentStatus:'Credit',subtotal:total,
     taxTotal:0,totalAmount:total,items:lines.map(l=>({productId:l.productId,quantity:l.qty,unitCost:l.cost,subtotal:l.qty*l.cost,expiryDate:'2035-12-31'}))})
   const state=await update()
   const filtered=state.products.filter((p:any)=>p.name.startsWith('Boundary '))
   expect(filtered).toHaveLength(501)
   expect(filtered.slice(-2).map((p:any)=>p.id)).toEqual(['scope-500','scope-501'])
   const ids=filtered.map((p:any)=>p.id)
   expect((await request({action:'bulk',ids,enabled:true})).status).toBe(422)
   expect((await request({action:'bulk',ids:[ids[500]],enabled:true},cash)).status).toBe(403)
   const page=await browser.page(1280,base,headers)
   try{
     await page.goto(base+'/operator')
     await page.getByText('Online catalogue').first().click()
     const query=page.getByPlaceholder('Find a product')
     await query.fill('Boundary ')
     const choose=page.getByText('Select up to 500')
     await choose.click()
     await query.fill('Boundary 501')
     expect(await page.getByText('Include (0)').isDisabled()).toBe(true)
     await query.fill('Boundary ')
     await choose.click()
     expect(await page.getByLabel('Select Boundary 500').isChecked()).toBe(true)
     expect(await page.getByLabel('Select Boundary 501').isDisabled()).toBe(true)
     const response=page.waitForResponse((r:any)=>r.url().endsWith('/publication')&&r.request().method()==='PUT',{timeout:40000})
     await page.getByText('Include (500)').click()
     const r=await response
     expect(r.status()).toBe(200)
     expect(r.request().postDataJSON().ids).toEqual(ids.slice(0,500))
     const states=[]
     for(let cycle=0;cycle<12;cycle++){
       await sync()
       const pending=(await q("SELECT count(*) n FROM hybrid.events WHERE direction='out' AND NOT acked AND kind='catalogue'"))[0]
       const visible=(await read()).products.filter((p:any)=>ids.includes(p.id)).length
       states.push({cycle,visible,pending:+pending.n})
       expect([0,500]).toContain(visible)
       if(!Number(pending.n))break
     }
     expect(states.at(-1)?.pending).toBe(0)
     const store=await read()
     const snapshot=store.products.filter((p:any)=>ids.includes(p.id))
     expect(snapshot).toHaveLength(500)
     expect(snapshot.find((p:any)=>p.id===ids[500])).toBeUndefined()
     const last=snapshot.find((p:any)=>p.id===ids[499])
     expect(Number(last.available)).toBe(31)
     await query.fill('Boundary 50')
     await page.getByText('Include (0)').waitFor()
     expect(await page.locator('.pub-item').count()).toBe(2)
     if(env.R11_SCOPE){
       const fs=await import('node:fs')
       fs.writeFileSync(join(env.R11_SCOPE,mode+'-scope.json'),JSON.stringify({bill,lines,states,selected:r.request().postDataJSON().ids,actual:snapshot.map((p:any)=>[p.id,p.available]),rejected501:true,cash:403}))
       await page.screenshot({path:join(env.R11_SCOPE,mode+'-scope.png')})
     }
   }finally{await page.close()}
   await q("UPDATE shop_products SET is_active=false WHERE tenant_id=$1 AND id LIKE 'scope-%'",tenant)
   await sync()
 })

 it('publishes verified derivatives, retries failed replacements and withdraws from search, detail and cache',async()=>{
   const file=await image('MILK','#226883');
   const upload=(id:string,data:string)=>update({action:'image',id,data});
   const failFile=async(data:string)=>expect((await request({action:'image',id:sku,data})).status).toBe(422);
   await failFile('bm90LWFuLWltYWdl');
   await failFile((await sharp({create:{width:6001,height:3,channels:3,background:'white'}}).png().toBuffer()).toString('base64'));
   await failFile(Buffer.alloc(4194305).toString('base64'));
   await upload(sku,file);
   await sync();await sync();
   const milk=async()=> (await read()).products.find((p:any)=>p.id===sku);
   const old=(await milk()).image;
   expect(old).toBeTruthy();
   const url=(id:string)=>origin+'/api/store/'+mode+'/media/'+id;
   const original=(await q("SELECT * FROM hybrid.asset WHERE class='original' AND owner_id=$1",sku))[0];
   expect((await fetch(url(original.id))).status).toBe(404);
   const m=await sharp(Buffer.from(await (await fetch(url(old))).arrayBuffer())).metadata();
   expect(m.format).toBe('webp');expect(m.exif).toBeUndefined();
   const sent=uploads;
   await upload(sku,file);await sync();
   expect(uploads).toBe(sent);
   fail=true;
   await upload(sku,await image('MILK','#2d6996'));await sync();
   expect((await milk()).image).toBe(old);
   expect((await fetch(url(old))).ok).toBe(true);
   fail=false;await sync();
   const changed=await milk();
   expect(changed.image).not.toBe(old);
   expect((await fetch(url(old))).status).toBe(404);
   await expect(new PrivateVolume(path('full'),Number.MAX_SAFE_INTEGER).put(s,randomUUID(),Buffer.from('x'))).rejects.toThrow('capacity');
   const p=await browser.page(390,origin);
   await visit(p,'/login');
   await p.fill('input[type=tel]','03000000001');await p.fill('input[type=password]','1234');
   await p.click('button.btn-primary');await p.waitForURL((u:URL)=>!u.pathname.endsWith('/login'));
   await showMilk(p);
   await b.queueCheck(p,mode);
   await p.locator('.pdp-sticky-bar__cta').click();await p.waitForTimeout(450);
   await p.locator('.pdp-sticky-bar__cart').click();
   await p.waitForURL('**/cart');
   await product({suspended:true});await sync();
   expect(await milk()).toBeUndefined();
   expect((await fetch(url(changed.image))).status).toBe(404);
   await p.goBack();
   await p.getByText('Product not found').first().waitFor();
   await visit(p,'/products?search=milk');
   await expect.poll(()=>p.getByText('Garden milk',{exact:true}).count()).toBe(0);
   expect(await p.evaluate((k:string)=>localStorage.getItem(k),'myshop:catalogue:'+mode)).toBeNull();
   await visit(p,'/cart');await p.getByText('Garden milk',{exact:true}).first().waitFor();
   await p.getByRole('button',{name:/Proceed to Checkout/i}).click();
   await p.getByText(/Online ordering is temporarily unavailable/).waitFor();
   await p.close();
   await expect(scoped(cloud,s,c=>receiver(storage)(c,s,{serial:1,id:old,data:file}))).rejects.toThrow('withdrawn');
   await update({action:'category',id:'fresh',enabled:true});await sync();expect(await milk()).toBeUndefined();
   await product({price:190,maximum:3});await sync();
   expect((await milk()).price).toBe('190.00');
   await q("UPDATE categories SET archived_at=now() WHERE id='fresh'");await sync();expect((await read()).products).toHaveLength(0);
   await q("UPDATE categories SET archived_at=NULL WHERE id='fresh'");
   await q("UPDATE shop_products SET is_active=false WHERE id=$1",sku);await sync();expect(await milk()).toBeUndefined();
   await q("UPDATE shop_products SET is_active=true,category_id='new' WHERE id=$1",sku);await sync();expect(await milk()).toBeUndefined();
   await q("UPDATE shop_products SET category_id='fresh' WHERE id=$1",sku);
   await upload(tea,await image('TEA','#a84828'));await upload(rice,await image('RICE','#26765a'));
   for(let i=0;i<4;i++)await sync();
   expect((await read()).products.every((p:any)=>p.image)).toBe(true);
   await control.change(s,'pause',1);await sync();await sync();expect((await read()).reason).toBe('paused');
   await control.change(s,'resume',1);await sync();
   expect((await read()).ordering).toBe(false);
   for(const route of ['/api/mobile/orders','/api/mobile/checkout/preflight','/api/store/'+mode+'/orders'])
     expect((await fetch(origin+route,{method:'POST'})).status).toBe(404);
 });

 it('keeps the shop open offline and applies the new stock once even after lost ACK',async()=>{
   const owner=await browser.page(1280,base,headers);
   await owner.goto(base+'/operator');await owner.getByText('Online catalogue').first().click();
   await owner.getByText('Garden milk').first().click();
   await browser.shot(owner,'operator');await owner.close();
   const page=await browser.page(1260,origin);
   const current=await showMilk(page);
   expect(current.products.find((p:any)=>p.id===sku).available).toBe('9');
   expect(current.products.filter((p:any)=>p.image)).toHaveLength(3);
   await browser.shot(page,'current');
   const port=server.api.address().port;
   await new Promise<void>(r=>server.api.close(()=>r()));
   await expect(bridge().once()).rejects.toThrow();
   offset=31000;
   const phone=await browser.page(390,origin);
   const offline=await showMilk(phone);
   expect(offline.reason).toBe('disconnected');expect(offline.ordering).toBe(false);
   expect(offline.products.filter((p:any)=>p.image)).toHaveLength(3);
   await browser.shot(phone,'offline');
   await phone.locator('.pdp-sticky-bar__cta').waitFor();
   await browser.shot(phone,'detail');await phone.close();
   // Remove only the synthetic shadow-stock probe before checking journal invariants.
   await q('DELETE FROM shop_inventory WHERE product_id=$1 AND warehouse_id<>$2',sku,shop.warehouseId);
   const before=await figures(S.db,shop);
   const sale={saleNumber:'SALE-04-'+mode,subtotal:180,taxTotal:0,discountTotal:0,grandTotal:180,totalPaid:180,changeDue:0,
     paymentMethod:'Cash',paymentDetails:[{method:'Cash',amount:180,bankAccountId:shop.cashId}],terminalId:till,branchId:branch,
     items:[{productId:sku,quantity:1,unitPrice:180,taxAmount:0,discountAmount:0,subtotal:180}]};
   const post=()=>fetch(base+'/api/shop/sales',{method:'POST',headers:cash,body:proof(sale)});
   if(network){
     const bad=await fetch(base+'/api/shop/sales',{method:'POST',headers:{...cash,'x-myshop-device-token':'wrong'},body:proof(sale)});
     expect([401,403]).toContain(bad.status);
     sale.terminalId='ignored';
   }
   const result=await post(),body=await result.text();expect(result.status,body).toBe(201);
   const id=JSON.parse(body).id;
   const after=await figures(S.db,shop);
   expect([after.onHand-before.onHand,after.cash-before.cash,after.gl.sales-before.gl.sales,after.gl.cogs-before.gl.cogs])
     .toEqual([-1,180,-180,60]);
   expect((await q('SELECT terminal_id FROM shop_sales WHERE id=$1',id))[0].terminal_id).toBe(till);
   expect(await q('SELECT FROM hybrid.pending')).toHaveLength(1);
   await assertBooks(S.db,shop.tenantId);
   const milk=async()=> (await read()).products.find((p:any)=>p.id===sku);
   expect((await milk()).available).toBe('9');
   server.api.listen(port,'127.0.0.1');await once(server.api,'listening');offset=0;
   const child=spawn(process.execPath,['hybrid-tests/crash.mjs',server.origin,proof(s),home,mode,'catalogue'],{windowsHide:true,timeout:20000});
   let stderr='';child.stderr?.on('data',d=>stderr+=d);
   expect((await once(child,'exit'))[0],stderr).toBe(42);
   expect((await milk()).available).toBe('8');
   const serial=(await read()).serial;
   expect((await q("SELECT FROM hybrid.events WHERE direction='out' AND NOT acked")).length).toBeGreaterThan(0);
   await host.query("UPDATE hybrid.site SET deadline=now()-interval '1 second' WHERE tenant=$1",[mode]);
   await sync([1]);await sync([2]);
   expect((await read()).serial).toBe(serial);
   expect(await q('SELECT id FROM shop_sales WHERE tenant_id=$1',shop.tenantId)).toHaveLength(1);
   expect(await q("SELECT FROM hybrid.events WHERE direction='out' AND NOT acked")).toHaveLength(0);
   const refreshed=await showMilk(page);
   expect(refreshed.products.find((p:any)=>p.id===sku).available).toBe('8');
   await browser.shot(page,'reconnected');await page.close();
   await sellLines(S.shop,shop,[[extra,1,180]],{terminalId:till});
   await assertBooks(S.db,shop.tenantId);
   await returnLines(S.returns,S.db,shop,id,'CASH',[[sku,1]],'FULL');
   await assertBooks(S.db,shop.tenantId);
   await sync();expect((await milk()).available).toBe('9');
 });

 it('atomically activates multiple chunks and rejects stale or out-of-sequence manifests',async()=>{
   const {receiveCatalogue}=await import('../hybrid/catalogueSync.js');
   const before=Number((await read()).serial);
   // Deliberately skip part zero. Neither the staged bytes nor the head can commit on failure.
   for(const serial of [before,before+1,before+2]){
     await expect(scoped(cloud,s,c=>receiveCatalogue(c,s,{operation:'test',kind:'catalogue',
       payload:proof({serial,parts:2,part:1,content:'W10=',hash:digest('[]')})}))).rejects.toThrow(/sequence|digest/);
   }
   expect(Number((await read()).serial)).toBe(before);
   expect((await scoped(cloud,s,c=>c.query('SELECT FROM hybrid.chunks'))).rows).toHaveLength(0);
   await q(`INSERT INTO shop_products(tenant_id,id,name,sku,category_id,retail_price)
     SELECT $1,'demo-'||n,'Extra item '||n,'temp-'||n,'fresh',180 FROM generate_series(1,50) n`,shop.tenantId);
   await sync();
   expect((await read()).products).toHaveLength(53);
   const parts=await q("SELECT FROM hybrid.events WHERE operation LIKE $1 AND direction='out'",'catalogue-'+(before+1)+'-%');
   expect(parts.length).toBeGreaterThan(1);
   await q("UPDATE shop_products SET is_active=false WHERE tenant_id=$1 AND id LIKE 'demo-%'",shop.tenantId);
   await sync();expect((await read()).products).toHaveLength(3);
 });

 it('reconciles a missed change, concurrent scan, delayed inventory and a restored older local database',async()=>{
   const annex=(await q("SELECT id FROM shop_warehouses WHERE tenant_id=$1 AND code='ANNEX'",shop.tenantId))[0].id;
   const move=async(warehouseId:string,quantity:number)=>S.shop.adjustInventory(shop.tenantId,{
      productId:sku,warehouseId,quantity,type:'TRANSFER',userId:shop.owner,referenceId:randomUUID()
   });
   await move(shop.warehouseId,-1);await move(annex,1);
   await sync();
   expect((await read()).products.find((p:any)=>p.id===sku).available).toBe('8');
   await purchase(S.procurement,shop,[{productId:sku,qty:1,cost:60}]);await sync();
   expect((await read()).products.find((p:any)=>p.id===sku).available).toBe('9');
   const dump=path('.backup');
   run('pg_dump','-Fc','-f',dump,'-d',home);
   const readMilk=async()=> (await read()).products.find((p:any)=>p.id===sku);
   await q("UPDATE shop_inventory SET quantity_reserved=3 WHERE product_id=$1",sku);
   await q('DELETE FROM hybrid.dirty WHERE tenant=$1',mode);
   await sync();expect((await readMilk()).available).toBe('8');
   const concurrent=new Connector({env:opt,pool:worker,remote,readEpoch:lab.epoch,catalogue:{
     prepare:async(c,b,peer)=>{
       await q('UPDATE shop_inventory SET quantity_reserved=4 WHERE product_id=$1',sku);
       return prepare(c,b,peer);
     }
   }});
   await concurrent.once();
   expect((await q('SELECT * FROM hybrid.dirty WHERE tenant=$1',mode)).length).toBeGreaterThan(0);
   await sync();expect((await readMilk()).available).toBe('7');
   await host.query("UPDATE hybrid.catalogue SET checked=now()-interval '62 seconds' WHERE tenant=$1",[mode]);
   expect((await read()).reason).toBe('stale');
   await sync();expect((await read()).reason).toBe('current');
   const copy=home+'backup';
   run('createdb',copy);run('pg_restore','--exit-on-error','-d',copy,dump);
   await lab.database(copy);
   expect(await bridge([2],await lab.role(copy,'hybrid_worker')).once()).toBe('review');
   expect((await read()).reason).toBe('recovering');
   expect((await readMilk()).available).toBe('7');
 });

 it('enforces scoped read privileges and object ownership through independent restore',async()=>{
   expect((await reader.query('SELECT * FROM hybrid.asset')).rows).toHaveLength(0);
   await expect(H((c:any)=>c.query('UPDATE hybrid.asset SET published=true'))).rejects.toThrow(/permission/);
   expect((await scoped(reader,{...s,branch:'west'},async c=>(await c.query('SELECT * FROM hybrid.asset')).rows))).toHaveLength(0);
   const publicImage=(await read()).products.find((p:any)=>p.id===sku).image;
   if(network){
     const simple=await (await fetch(origin+'/api/store/simple/catalogue')).json();
     expect(simple.products.find((p:any)=>p.id===sku).image).not.toBe(publicImage);
     expect((await fetch(origin+'/api/store/simple/media/'+publicImage)).status).toBe(404);
     const page=await browser.page(390,origin);
     for(const slug of ['simple','network','simple']){
       const response=await showMilk(page,slug);
       expect(response.products.find((p:any)=>p.id===sku).image).toBe(slug==='simple'?simple.products.find((p:any)=>p.id===sku).image:publicImage);
     }
     await page.close();
   }
   const entries=[];
   for(const [kind,role] of [['invoice','customer'],['voice','staff'],['proof','reviewer'],['original','staff'],['banner','public']]){
     const id=randomUUID(),bytes=Buffer.from('private test '+kind);
     await storage.put(s,id,bytes);
     await host.query(`INSERT INTO hybrid.asset VALUES($1,$2,$3,$3::uuid,'fixture',$4,'application/octet-stream',$5,$6,$7,$8)`,
       [mode,s.branch,id,kind,bytes.length,digest(bytes.toString()),[role+':123'],role==='public']);
     entries.push({id,role,bytes});
   }
   const decisions=async(pool:any,v:any)=>{
     const get=gatewayRead(v);
     for(const {id,role,bytes} of entries){
       const fetchAsset=(actor?:any)=>scoped(pool,s,c=>get(c,s,id,actor));
       if(role==='public'){expect(await fetchAsset()).toEqual(bytes);continue}
       const actor={...s,id:'123',role};
       expect(await fetchAsset(actor)).toEqual(bytes);
       for(const wrong of [undefined,{...actor,tenant:'other'},{...actor,branch:'other'},{...actor,id:'other'},{...actor,role:'other'}])
         await expect(fetchAsset(wrong)).rejects.toThrow('private');
     }
     expect(await scoped(pool,s,c=>get(c,s,publicImage))).toEqual(await storage.get(s,publicImage));
   };
   expect((await H((c:any)=>c.query('SELECT FROM hybrid.asset WHERE NOT published')) as any).rows).toHaveLength(0);
   await decisions(cloud,storage);
   const restored=home+'media',backup=path('.host'),folder=path('restored');
   // All writes quiesced. Take one complete metadata and immutable-volume checkpoint.
   run('pg_dump','-Fc','-f',backup,'-d','group_a_old');
   cpSync(path('volume'),folder,{recursive:true});
   run('createdb',restored);run('pg_restore','--exit-on-error','-d',restored,backup);
   const restoredRoot=await lab.database(restored),r=await lab.role(restored,'hybrid_worker');
   const manifest=(db:any)=>db.query('SELECT tenant,branch,id,owner_id,sha,published,version FROM hybrid.asset ORDER BY id');
   expect((await manifest(restoredRoot)).rows).toEqual((await manifest(host)).rows);
   const v=new PrivateVolume(folder);
   await decisions(r,v);
   const verify=()=>scoped(r,s,c=>verifyVolume(c,s,v));
   expect((await verify()).damaged).toEqual([]);
   const obj=join(folder,readdirSync(folder)[0],publicImage);
   renameSync(obj,obj+'.lost');
   expect((await verify()).damaged).toEqual([publicImage]);
   writeFileSync(obj,'corrupt');
   await expect(scoped(r,s,c=>gatewayRead(v)(c,s,publicImage))).rejects.toThrow('integrity');
   expect((await verify()).damaged).toEqual([publicImage]);
   await v.put(s,publicImage,await storage.get(s,publicImage));
   expect((await verify()).damaged).toEqual([]);
   if(!network)return; // Keep the first isolated tenant available for the shared-browser switch.
   await admin.change({tenant:'simple',branch:'east',installation:'pc-simple'},'revoke',1);
   expect((await fetch(origin+'/api/store/simple/catalogue')).status).toBe(404);
   await admin.change(s,'revoke',1);
   expect((await fetch(origin+'/api/store/'+mode+'/media/'+publicImage)).status).toBe(404);
   await expect(remote.send('acquire',{epoch:lab.epoch()})).rejects.toThrow();
 });
});
