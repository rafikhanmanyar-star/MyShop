const {Pool}=require('pg'),assert=require('node:assert/strict');
async function testPool(pool){
 const q=(sql)=>pool.query(sql);
 await q("SET ROLE myshop_migrator; INSERT INTO tenants(id,name,email) VALUES('pa','pa','pa@example.invalid'),('pb','pb','pb@example.invalid');RESET ROLE");
 let pid;
 for(const tenant of ['pa',null,'pb',null,'pa']){
  const c=await pool.connect();
  try {
   await c.query('BEGIN;SET LOCAL ROLE myshop_api');
   if(tenant)await c.query("SELECT set_config('app.current_tenant_id',$1,true)",[tenant]);
   if(tenant)await c.query("INSERT INTO idempotency_keys(tenant_id,idem_key,scope,request_hash) VALUES($1,'one','x','h') ON CONFLICT DO NOTHING",[tenant]);
   const r=await c.query("SELECT pg_backend_pid() pid,ARRAY(SELECT tenant_id FROM idempotency_keys) visible");
   pid??=r.rows[0].pid;
   assert.equal(pid,r.rows[0].pid);
   assert.deepEqual(r.rows[0].visible,tenant?[tenant]:[]);
   await c.query(tenant==='pb'?'ROLLBACK':'COMMIT');
  }finally{c.release()}
 }
 console.log('PASS single connection: A, absent, B rollback, absent, A');
}
module.exports=testPool;
