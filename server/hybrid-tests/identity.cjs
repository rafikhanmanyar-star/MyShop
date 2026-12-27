const crypto=require('node:crypto')
const bcrypt=require('bcryptjs')
const assert=require('node:assert/strict')
function identities(){
 const pin=()=>Array.from({length:4},()=> 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join('')
 return ['a','b'].map((id,i)=>({
  shopSlug:'stage-'+id,username:'owner',password:crypto.randomBytes(18).toString('hex'),
  customer:{phone:'0300000000'+(1+i),password:pin()},rider:{phone:'0300000000'+(3+i),password:pin()}
 }))
}
async function seed(db,shops){
 const {normalizePakistanPhoneForStorage}=await import('../dist/utils/pakistanMobile.js')
 const {cloudCompanyChart}=await import('../dist/services/coaSeedService.js')
 const {parseCompany}=await import('../dist/services/platformCompanyService.js')
 const {assertMobilePasswordValid}=await import('../dist/services/customerIdentityService.js')
 const q=(s,a)=>db.query(s,a)
 await q('BEGIN')
 try {
   const {rows:[target]}=await q("SELECT current_user AS role,current_database() AS db,ready FROM cloud_schema_ready")
   assert.deepEqual(target,{role:'myshop_migrator',db:process.env.GA_IDENTITY_DB,ready:true})
   await q('LOCK TABLE tenants IN SHARE ROW EXCLUSIVE MODE')
   assert.equal((await q('SELECT FROM tenants LIMIT 1')).rowCount,0,'Refuse to reseed a populated database')
   const actor=crypto.randomUUID()
   await q("INSERT INTO platform_admins(id,username,password) VALUES($1,'fixture_operator',$2)",[actor,await bcrypt.hash(crypto.randomUUID(),12)])
   for(const [i,shop] of shops.entries()){
     const label=['A','B'][i]
     assert.match(shop.shopSlug,/^(simple|network|stage-b)$/)
     const {profile}=parseCompany({company_name:'STAGING Shop '+label,slug:shop.shopSlug,email:shop.shopSlug+'@example.invalid',timezone:'Asia/Karachi',adminName:'Synthetic Owner '+label,username:shop.username,password:shop.password},true)
     const {rows:[{tenant}]}=await q("SELECT platform_save_company($1,'fixture_operator',NULL,$2::jsonb,$3,$4::jsonb)->>'id' AS tenant",[actor,JSON.stringify(profile),await bcrypt.hash(shop.password,12),JSON.stringify(cloudCompanyChart())])
     shop.tenant=tenant
     await q("UPDATE shop_branches SET name=$2,latitude=1.1,longitude=1.1 WHERE tenant_id=$1",[tenant,'STAGING Branch '+label])
     await q("UPDATE shop_terminals SET name=$2 WHERE tenant_id=$1",[tenant,'STAGING Terminal '+label])
     await q("INSERT INTO mobile_ordering_settings(tenant_id,is_enabled,order_acceptance_start,order_acceptance_end,rider_assignment_mode) VALUES($1,true,'00:00','23:59:59','manual') ON CONFLICT (tenant_id) DO UPDATE SET is_enabled=EXCLUDED.is_enabled,order_acceptance_start=EXCLUDED.order_acceptance_start,order_acceptance_end=EXCLUDED.order_acceptance_end,rider_assignment_mode=EXCLUDED.rider_assignment_mode",[tenant]) // UAT26 CL-N5: company setup now provisions the row
     for(const [j,product] of ['Notebook','Pencil'].entries()){
       const {rows:[{id}]}=await q('INSERT INTO shop_products(tenant_id,name,sku,cost_price,retail_price,mobile_price,mobile_visible) VALUES($1,$2,$3,$4,$5,$5,true) RETURNING id',[tenant,'Sample '+product+' '+label,'DEMO-'+label+'-'+(j+1),[60,10][j],[100,20][j]])
       assert.equal((await q('INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) SELECT tenant_id,id,$2,50 FROM shop_warehouses WHERE tenant_id=$1',[tenant,id])).rowCount,1)
     }
     for(const item of [shop.customer,shop.rider])assertMobilePasswordValid(item.password)
     const customer=[crypto.randomUUID(),tenant,'Synthetic Customer '+label,'+92'+shop.customer.phone.slice(1),await bcrypt.hash(shop.customer.password,12),'Test address '+label]
     await q("INSERT INTO customers(id,tenant_id,name,phone_number,password,address,is_loyalty_member,created_from) VALUES($1,$2,$3,$4,$5,$6,true,'MOBILE')",customer)
     await q("INSERT INTO mobile_customers(id,tenant_id,name,phone,password,address_line1,is_verified) VALUES($1,$2,$3,$4,$5,$6,true)",customer)
     shop.customer.id=customer[0]
     if (i===0){
       shop.other={phone:'03000000005',password:shop.customer.password}
       const second=[crypto.randomUUID(),tenant,'Other Buyer','+92'+shop.other.phone.slice(1),customer[4],'Test address C']
       await q("INSERT INTO customers(id,tenant_id,name,phone_number,password,address,is_loyalty_member,created_from) VALUES($1,$2,$3,$4,$5,$6,true,'MOBILE')",second)
       await q("INSERT INTO mobile_customers(id,tenant_id,name,phone,password,address_line1,is_verified) VALUES($1,$2,$3,$4,$5,$6,true)",second)
     }
     const riderPhone=normalizePakistanPhoneForStorage(shop.rider.phone)
     assert(riderPhone&&/^\+923\d{9}$/.test(riderPhone))
     const created=await q("INSERT INTO riders(tenant_id,name,phone_number,password_hash,status) VALUES($1,$2,$3,$4,'AVAILABLE') RETURNING id",[tenant,'Synthetic Rider '+label,riderPhone,await bcrypt.hash(shop.rider.password,12)])
     shop.rider.id=created.rows[0].id
   }
   await q("DELETE FROM platform_admins WHERE id=$1",[actor])
   await q('COMMIT')
 }catch(e){await q('ROLLBACK');throw e}
}

// Only a PG18 qualification cluster created by run.ps1 may host these synthetic accounts.
module.exports=async function prepare(binding,warehouse){
 const env=process.env,mode=binding.tenant,{Client}=require('pg')
 assert.match(mode,/^(simple|network)$/)
 assert.equal(env.PGHOST,'127.0.0.1')
 assert.equal(env.PGUSER,'proof_root')
 assert.match(env.PGPASSWORD,/^[a-f0-9]{32}$/)
 const {resolve,join}=require('path')
 assert.match(env.GA_TLS_DIR,/myshop-hybrid-synth-[a-f0-9]{32}$/)
 assert.equal(resolve(env.PROOF_DATA_DIR),join(env.GA_TLS_DIR,'db'))
 const database=env.GA_IDENTITY_DB='group_a_identity_'+mode
 const db=new Client({database:'postgres'})
 await db.connect()
 try{
   assert.equal(resolve((await db.query('show data_directory')).rows[0].data_directory),resolve(env.PROOF_DATA_DIR))
   if(!(await db.query("select from pg_roles where rolname='myshop_api'")).rowCount){
     await db.query("create role myshop_migrator login noinherit nobypassrls;create role myshop_api login noinherit nobypassrls password '"+env.PGPASSWORD+"'")
   }
   await db.query('create database '+database+' owner myshop_migrator')
 }finally{await db.end()}
 const admin=new Client({database})
 await admin.connect()
 const shops=identities()
 shops[0].shopSlug=mode
 try{
   await admin.query('set role myshop_migrator')
   await require('../cloud/migrate.cjs').migrate(admin)
   const staffAccess=require('node:fs').readFileSync(require('node:path').resolve(__dirname,'../hybrid/staff-access.sql'),'utf8')
   await admin.query(staffAccess)
   await admin.query(staffAccess)
   const viewAccess=await admin.query("SELECT has_table_privilege('myshop_api','budget_vs_actual_view','SELECT') ok")
   assert.equal(viewAccess.rows[0].ok,false)
   console.log('PASS restricted lab role has no legacy budget view grant')
   await seed(admin,shops)
   if(env.R5_CLOUD){
     // The seeded administrator is limited to the original branch. Exercise a
     // separate shop-wide role as well, without altering existing assignments.
     await admin.query("INSERT INTO users(id,tenant_id,username,name,role,password) VALUES($1,$2,'executive','Synthetic report owner','admin',$3)",[crypto.randomUUID(),shops[1].tenant,await bcrypt.hash(shops[1].password,12)])

     for(const [label,value] of [['West',921],['East',736]]){
       const tenant=shops[1].tenant
       const {rows:[b]}=await admin.query("INSERT INTO shop_branches(tenant_id,name,code) VALUES($1,$2,$3) RETURNING id",[tenant,label+' review','R5-'+label])
       await admin.query("INSERT INTO shop_sales(tenant_id,branch_id,sale_number,subtotal,discount_total,tax_total,grand_total,payment_method,status,created_at) VALUES ($1,$2,$3,$4,0,0,$4,'Cash','Completed',now())",[tenant,b.id,'Selection-'+label,value])
     }
   }
   // Only these two fixture IDs match the authenticated laboratory catalogue.
   await admin.query("INSERT INTO shop_products(tenant_id,id,name,sku,cost_price,retail_price,mobile_price,mobile_visible) VALUES($1,'same-product','Garden milk','same-product',60,180,180,true),($1,'tea','Breakfast tea','tea',60,180,180,true)",[shops[0].tenant])
   // The disposable bridge is bound to "east". Its branch must exist for pin validation.
   await admin.query("INSERT INTO shop_branches(id,tenant_id,name,code,latitude,longitude) VALUES($1,$2,'Mapped branch','EAST',1.1,1.1)",[binding.branch,shops[0].tenant])
   shops[1].bank=(await admin.query("INSERT INTO shop_bank_accounts(tenant_id,name,account_type,currency) VALUES($1,'Synthetic cash','Cash','PKR') RETURNING id",[shops[1].tenant])).rows[0].id
   await admin.query("UPDATE mobile_ordering_settings SET minimum_order_amount=0,delivery_fee=0")
 }finally{await admin.end()}
 Object.assign(env,{MYSHOP_EDITION:'cloud',MYSHOP_REQUIRE_DIRECTORY:'true',MYSHOP_API_MODE:'clients',MYSHOP_API_HOST:'api.staging.invalid',
   MYSHOP_CONTROL_HOST:'control.staging.invalid',CF_ACCESS_TEAM_DOMAIN:'synthetic.cloudflareaccess.com',CF_ACCESS_AUD:'0'.repeat(64),
   DATABASE_URL:'postgresql://myshop_api:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+database,
   MYSHOP_FULFILLMENT_DIRECTORY:JSON.stringify([{tenantId:shops[0].tenant,slug:mode,mode:'hybrid',binding,warehouse},
     {tenantId:shops[1].tenant,slug:shops[1].shopSlug,mode:'cloud'}])})
 return {...shops[0],native:shops[1]}
}
