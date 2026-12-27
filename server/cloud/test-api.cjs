// Requires the disposable cluster and fresh_test database built by test-migrations.cjs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pg = require('pg');
const http = require('node:http');
const bcrypt = require('bcryptjs');
async function verify(){
 if(process.env.PGHOST!=='127.0.0.1'||process.env.PGUSER!=='audit_root'||process.env.PGDATABASE!=='myshop'||
    !/^5[2-9]\d{3}$|^6[0-3]\d{3}$/.test(process.env.PGPORT))throw Error('Disposable loopback database required');
 const admin=new pg.Client({database:'fresh_test'});
 await admin.connect();
 const secret=crypto.randomBytes(20).toString('hex');
 try{
   await admin.query("ALTER ROLE myshop_api LOGIN PASSWORD '"+secret+"'");
   for(const tenant of ['alpha','bravo']){
     await admin.query('INSERT INTO tenants(id,slug,name,email) VALUES($1,$1,$1,$2)',[tenant,tenant+'@example.invalid']);
     await admin.query("INSERT INTO users(id,tenant_id,username,name,role,password) VALUES($1,$1,'owner',$1,'admin',$2)",[tenant,await bcrypt.hash(tenant,5)]);
     await admin.query('INSERT INTO shop_branches(id,tenant_id,name,code) VALUES($1,$1,$1,$1)',[tenant]);
     await admin.query("INSERT INTO shop_warehouses(id,tenant_id,name,code,is_active) VALUES($1,$1,'Synthetic','MAIN',true)",[tenant]);
     await admin.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$1,'Synthetic',$2,'MOBILE')",[tenant,tenant==='alpha'?'+923000000001':'+923000000002']);
     await admin.query("INSERT INTO mobile_customers(id,tenant_id,phone,name,is_verified) VALUES($1,$1,$2,'Synthetic',true)",[tenant,tenant==='alpha'?'+923000000001':'+923000000002']);
     await admin.query("INSERT INTO shop_products(id,tenant_id,name,sku,retail_price,cost_price) VALUES($1,$1,'Synthetic','ABC',180,60)",[tenant]);
     await admin.query("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) VALUES($1,$1,$1,12)",[tenant]);
   }
 }finally{await admin.end()}
 Object.assign(process.env,{
   DATABASE_URL:'postgresql://myshop_api:'+secret+'@127.0.0.1:'+process.env.PGPORT+'/fresh_test',
   NODE_ENV:'test',JWT_SECRET:crypto.randomBytes(32).toString('hex'),MYSHOP_EDITION:'cloud',
   MYSHOP_API_MODE:'clients',MYSHOP_API_HOST:'api.example.test',MYSHOP_CONTROL_HOST:'control.example.test',
   CF_ACCESS_TEAM_DOMAIN:'example.cloudflareaccess.com',CF_ACCESS_AUD:'a'.repeat(64)
 });
 const {createApp}=await import('../dist/api/app.js');
 const {getDatabaseService}=await import('../dist/services/databaseService.js');
 const db=getDatabaseService();
 const server=createApp().listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 const call=(path,token,body,branch)=>new Promise((resolve,reject)=>{
   const headers={host:'api.example.test','content-type':'application/json'};
   if(token)headers.authorization='Bearer '+token;
   if(path==='/api/mobile/orders')headers['x-shop-slug']=branch;
   else if(branch)headers['x-branch-id']=branch;
   const req=http.request({host:'127.0.0.1',port:server.address().port,path,method:body?'POST':'GET',headers},res=>{
     let data='';res.on('data',chunk=>data+=chunk);
     res.on('end',()=>resolve({status:res.statusCode,data:res.headers['content-type']?.includes('json')?JSON.parse(data):null}));
   });
   req.on('error',reject);req.end(body?JSON.stringify(body):undefined)
 });
 try {
   const [ready]=await db.query('SELECT current_user AS actor,ready FROM cloud_schema_ready');
   assert.deepEqual(ready,{actor:'myshop_api',ready:true});
   const login=(org_id,password)=>call('/api/auth/login',null,{username:'owner',password,org_id});
   assert.equal((await login('alpha','bravo')).status,401);
   assert.equal((await login(undefined,'alpha')).status,401);
   for(const t of ['alpha','bravo']){
     const result=await login(t,t);
     assert.equal(result.status,200);
     const {token,tenantId}=result.data;
     assert.equal(tenantId,t);
     assert.equal((await call('/api/shop/branches',token,undefined,t==='alpha'?'bravo':'alpha')).status,403);
     const owned=await call('/api/shop/branches',token);
     assert.equal(owned.status,200);
     assert.deepEqual(owned.data.map(b=>b.id),[t]);
     for(const path of ['settings/general','products','terminals','inventory','users','sales','categories','cash/books','procurement/supplier-payments']){
       const r=await call('/api/shop/'+path,token);
       if(r.status!==200)console.error(path,r.status,r.data?.error);
       assert.equal(r.status,200,path+' HTTP '+r.status);
     }
     for(const path of ['debug-uploads','data/backups','data/full-backup/history','data/import/portable','accounting/clear-transactions','cash/reconciliation']){
       const r=await call('/api/shop/'+path,token,/portable|clear|reconciliation/.test(path)?{}:undefined);
       assert.equal(r.status,404,path);
     }
     const customer=require('jsonwebtoken').sign({type:'mobile_customer',tenantId:t,customerId:t},process.env.JWT_SECRET,{expiresIn:'5m'});
     const order={items:[{productId:t,quantity:1}],branchId:t,paymentMethod:'SelfCollection',idempotencyKey:crypto.randomUUID()};
     const checkout=slug=>call('/api/mobile/orders',customer,order,slug);
     assert.equal((await checkout(t==='alpha'?'bravo':'alpha')).status,403);
     const placed=await checkout(t);
     assert.equal(placed.status,201,placed.data?.error);
     const retry=await checkout(t);
     assert.equal(retry.status,200);
     assert.equal(retry.data.duplicate,true);
     assert.equal(retry.data.id,placed.data.id);
     console.log('PASS native Cloud checkout, cross-slug denial and retry '+t);
     assert.equal((await call('/api/auth/logout',token,{})).status,200);
     assert.equal((await call('/api/shop/branches',token)).status,401);
   }
   // UAT26 CL-N4 / CL-N5 / CL-N6: a company made by platform setup (the real SQL function, then the app's provisioning,
   // all as myshop_api) can record an expense at once, save its online-ordering settings and read shop-wide reports.
   {
     const root=new pg.Client({database:'fresh_test'});await root.connect();
     try{await root.query("INSERT INTO platform_admins(id,username,password) VALUES('pa-uat26','uat26-platform','not-a-real-hash')")}finally{await root.end()}
     const {saveCompany}=await import('../dist/services/platformCompanyService.js');
     const company=await saveCompany({id:'pa-uat26',username:'uat26-platform'},null,{company_name:'UAT26 Cloud Shop',slug:'uat26-cloud',email:'uat26@example.invalid',
       timezone:'Asia/Karachi',adminName:'Synthetic Owner',username:'uat26owner',password:'synthetic-password-1234'});
     const login=await call('/api/auth/login',null,{username:'uat26owner',password:'synthetic-password-1234',org_id:company.id});
     assert.equal(login.status,200,JSON.stringify(login.data));
     const token=login.data.token;
     const cats=await call('/api/shop/expenses/categories',token);
     assert.equal(cats.status,200);
     assert.ok(cats.data.filter(c=>c.usable).length>0,'no usable category');
     const banks=await call('/api/shop/bank-accounts',token);
     const cash=banks.data.filter(b=>b.account_type==='Cash');
     assert.equal(cash.length,1);
     const rent=cats.data.find(c=>c.name==='Rent');
     assert.equal(rent?.usable,true);
     const put=(path,body)=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path,method:'PUT',headers:{host:'api.example.test','content-type':'application/json',authorization:'Bearer '+token}},res=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>resolve({status:res.statusCode,data:d}))});req.on('error',reject);req.end(JSON.stringify(body))});
     const exp=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/api/shop/expenses',method:'POST',headers:{host:'api.example.test','content-type':'application/json',authorization:'Bearer '+token,'idempotency-key':crypto.randomUUID()}},res=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>resolve({status:res.statusCode,data:d}))});req.on('error',reject);
       req.end(JSON.stringify({expenseDate:new Date().toISOString().slice(0,10),accountId:rent.accountId,amount:75,description:'UAT26 first expense',paymentAccountId:cash[0].id,paymentMethod:'CASH'}))});
     assert.equal(exp.status,201,exp.data);
     // Review E-2: a saved SMS token (set by support) never comes back in the save answer.
     {const r2=new pg.Client({database:'fresh_test'});await r2.connect();try{await r2.query("UPDATE mobile_ordering_settings SET twilio_auth_token='uat27-secret-token' WHERE tenant_id=$1",[company.id])}finally{await r2.end()}}
     const settings=await put('/api/shop/mobile-orders/settings',{is_enabled:true,minimum_order_amount:0,delivery_fee:50,twilio_auth_token:'browser-attempt'});
     assert.equal(settings.status,200,settings.data);
     assert.ok(!settings.data.includes('uat27-secret-token')&&!settings.data.includes('browser-attempt')&&!JSON.parse(settings.data).hasOwnProperty('twilio_auth_token'),'token in save answer');
     assert.equal(JSON.parse(settings.data).twilio_auth_token_set,true);
     assert.equal(JSON.parse(settings.data).is_enabled,true);
     {const r3=new pg.Client({database:'fresh_test'});await r3.connect();try{assert.equal((await r3.query('SELECT twilio_auth_token FROM mobile_ordering_settings WHERE tenant_id=$1',[company.id])).rows[0].twilio_auth_token,'uat27-secret-token')}finally{await r3.end()}}
     const branding=await put('/api/shop/mobile-orders/branding',{brand_color:'#123456'});
     assert.equal(branding.status,200,branding.data);
     const today=new Date().toISOString().slice(0,10);
     const summary=await call('/api/shop/reports/executive-summary?from='+today+'&to='+today,token);
     assert.equal(summary.status,200,JSON.stringify(summary.data));
     // uat.28 retest R-2: the stock reports run for the company's main branch; a location out of range is refused plainly.
     let mainBranch;
     {const r4=new pg.Client({database:'fresh_test'});await r4.connect();try{mainBranch=(await r4.query("SELECT id FROM shop_branches WHERE tenant_id=$1 AND code='MAIN'",[company.id])).rows[0].id}finally{await r4.end()}}
     for(const slug of ['low-stock','inventory-valuation','negative-stock','dead-stock','reorder-suggestions']){
       const r=await call('/api/shop/reports/data/inventory/'+slug+'?from='+today+'&to='+today+'&branchId='+encodeURIComponent(mainBranch),token);
       assert.equal(r.status,200,slug+' '+JSON.stringify(r.data));
     }
     const badLat=await put('/api/shop/mobile-orders/branding',{brand_color:'#123456',lat:'1234.5'});
     assert.equal(badLat.status,400,badLat.data);
     assert.match(JSON.parse(badLat.data).error,/^Latitude must be a number between -90 and 90/);
     console.log('PASS UAT26 new Cloud company: standard heads, cash account, first expense, ordering settings and branding saved, shop-wide reports');
   }
   console.log('PASS API tenant-specific login, wrong branch, cross-shop password, protected reads, denied routes, logout');
 }finally{server.close();await db.close()}
}
verify().catch(e=>{console.error(e.message,e.stack);process.exitCode=1});
