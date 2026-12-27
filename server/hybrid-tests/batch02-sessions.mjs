// Run only in the empty maintenance DB of the disposable, path-verified restore drill.
import assert from 'node:assert/strict'
import path from 'node:path'
import pg from 'pg'
const e=process.env
assert.equal(e.PGHOST,'127.0.0.1')
assert(+e.PGPORT>=53000 && +e.PGPORT<62500)
assert.match(e.B02_DRILL,/drill-[0-9a-f]{32}$/)
Object.assign(e,{MYSHOP_MODE:'simple',MYSHOP_EDITION:'simple',MYSHOP_HYBRID_ENABLED:'true'})
const c=new pg.Client({database:'postgres',host:e.PGHOST,port:+e.PGPORT,user:e.PGUSER,password:e.PGPASSWORD})
await c.connect()
const q=async(s,p)=>(await c.query(s,p)).rows
try{
  assert.equal(path.resolve((await q('show data_directory'))[0].data_directory),path.resolve(e.B02_DRILL,'db'))
  const {computeLiveShiftStats}=await import('../dist/services/shiftService.js')
  const {daySales}=await import('../dist/services/daySales.js')
  const db={query:q}
  await c.query(`BEGIN;
    CREATE SCHEMA hybrid;
    create table hybrid.receipts(tenant_id text,shift_id text,amount int,received date,operator text,counter text);
    create table hybrid.mapping(local_tenant text,local_branch text,tenant text,branch text);
    create table hybrid.dispatch(tenant text,branch text,stage text,ticket jsonb);
    create temp table cashier_shifts(id text,tenant_id text,business_date date,is_day boolean,status text,z_snapshot jsonb,closing_time timestamp,z_snapshot_at timestamptz);
    create temp table shop_sales(tenant_id text,id text,branch_id text,grand_total numeric,payment_method text,status text,shift_id text,correction_status text,payment_details jsonb,held_sale_id text,terminal_id text,user_id text,created_at timestamp,sale_number text,reverses_id text);
    create temp table shop_sale_items(tenant_id text,sale_id text,product_id text,quantity numeric,subtotal numeric);
    create temp table shop_products(tenant_id text,id text,name text);
    create temp table shop_sales_returns(tenant_id text,shift_id text,total_return_amount numeric,refund_method text,correction_status text,reverses_id text,created_by text,created_at timestamp,id text,return_number text,original_sale_id text);
    create temp table khata_ledger(tenant_id text,shift_id text,cash_source text,type text,amount numeric);
    create temp table shift_expenses(tenant_id text,shift_id text,amount numeric);
    insert into hybrid.mapping values('t','b','cloud','site');
    insert into cashier_shifts values ('a','t','2026-12-19',true,'open'),('b','t','2026-12-19',true,'open'),('c','t','2026-12-20',true,'open');
    insert into shop_sales values('t','till','b',100,'Cash','Refunded','a');
    insert into shop_sale_items values('t','till','tea',1,100),('t','first','milk',3,610),('t','late','tea',5,1040);
    insert into shop_sales_returns values('t','a',25,'CASH',null,null,'one',now(),'r','r','till');`)
  const read=(id,day=true)=>computeLiveShiftStats(db,'t',{id,is_day:day,terminal_id:id,cashier_id:id,opening_time:'2026-12-19'})
  const counter=await read('a')
  assert.deepEqual([counter.salesScope.total,counter.expectedCash,counter.totalRefundAmount],[100,75,25])
  await c.query(`insert into shop_sales values('t','first','b',610,'Hybrid COD','Completed',null),('t','late','b',1040,'Hybrid COD','Completed',null);
    insert into hybrid.dispatch values ('cloud','site','invoiced','{"sale":"first","businessDate":"2026-12-19"}'),('cloud','other','invoiced','{"sale":"late","businessDate":"2026-12-19"}');
    insert into hybrid.receipts values('t','a',20000,'2026-12-19','a','a'),('t','a',41000,'2026-12-19','a','a');`)
  const mixed=await read('a')
  assert.deepEqual([mixed.salesScope.total,mixed.salesScope.count,mixed.expectedCash],[710,2,685])
  await q("update cashier_shifts set status='closed', z_snapshot=$1 where id='a'",[{stats:mixed}])
  assert.equal((await read('b')).salesScope.total,0)
  await c.query(`insert into hybrid.dispatch values ('cloud','site','invoiced','{"sale":"late","businessDate":"2026-12-19"}');
    insert into hybrid.receipts values('t','b',50000,'2026-12-19','b','b'),('t','c',54000,'2026-12-20','c','c');`)
  assert.equal((await daySales(db,'t','a',0,0,0,true)).total,1040)
  const second=await read('b')
  assert.deepEqual([second.salesScope.total,second.expectedCash],[1040,500])
  await q("update cashier_shifts set status='closed', z_snapshot=$1 where id='b'",[{stats:second}])
  assert.equal((await daySales(db,'t','b',0,0,0,true)).total,0)
  const later=await read('c')
  assert.deepEqual([later.salesScope.total,later.expectedCash],[0,540])
  e.MYSHOP_MODE='network-main'
  const a=await read('a',false), b=await read('b',false), d=await read('c',false)
  assert.deepEqual([a.totalSales,b.totalSales,d.totalSales,a.expectedCash,b.expectedCash,d.expectedCash],[100,0,0,685,500,540])
  assert.equal(a.riderCashReceived+b.riderCashReceived,1110)
  console.log('PASS independent PG counter only, partial refund, mixed, branch isolation, late sync, two sessions, Network drawers and next day')
} finally { await c.query('ROLLBACK');await c.end() }
