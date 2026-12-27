import {it,expect} from 'vitest';
import {services,createShop,purchase} from '../services/corrections/test/kit.js';
import {sellLines,terminal,returnLines} from '../services/corrections/test/saleKit.js';
import {migrateCatalogue} from '../hybrid/catalogueSchema.js';
import {scoped} from '../hybrid/store.js';
import {mapLocalBranch} from '../hybrid/capture.js';
import {catalogue} from '../hybrid/projection.js';
import {randomUUID} from 'node:crypto';

const env=process.env,mode=env.MYSHOP_EDITION;
it.skipIf(env.GA_PHASE!=='5')('compares actual return movements and projected availability '+mode,async()=>{
 const lab=await import('./helpers.mjs');
 const name='group_a_'+mode,db=await lab.database(name);
 env.DATABASE_URL='postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+name;
 await (await import('../scripts/run-migrations.js')).runMigrations();
 const S=await services();
 try{
   if(!(await db.query("SELECT FROM pg_roles WHERE rolname='hybrid_editor'")).rowCount)await db.query('CREATE ROLE hybrid_editor');
   await migrateCatalogue(db,'shop');
   const worker=await lab.role(name,'hybrid_worker');
   for(const code of ['A','ZZ','linked']){
     const linked=code==='linked';
     const shop=await createShop(S.db,'trace'),tenant=shop.tenantId,till=await terminal(S.db,shop);
     const query=async(sql:string,...p:any[])=>(await db.query(sql,p)).rows;
     const branch=(await query('SELECT branch_id FROM shop_terminals WHERE id=$1',till))[0].branch_id;
     const wh=linked?branch:randomUUID(),other=shop.warehouseId,id=await shop.product('Milk',120);
     await purchase(S.procurement,shop,[{productId:id,qty:4,cost:60}]);
     await query("INSERT INTO shop_warehouses(id,tenant_id,name,code) VALUES($1,$2,'A store',$3)",wh,tenant,code);
     await S.shop.adjustInventory(tenant,{productId:id,warehouseId:wh,quantity:12,type:'IN',userId:shop.owner});
     await query("UPDATE shop_inventory SET quantity_reserved=2 WHERE product_id=$1 AND warehouse_id=$2",id,wh);
     const s={tenant,branch:'one',installation:randomUUID()};
     await query("INSERT INTO hybrid.site(tenant,branch,installation,fingerprint,status) VALUES($1,'one',$2,$2,'active')",tenant,s.installation);
     await mapLocalBranch(db,s,tenant,branch);
     await query("SELECT set_config('bridge.tenant',$1,false),set_config('bridge.branch','one',false)",tenant);
     await query("INSERT INTO hybrid.publication VALUES($1,'one',$2,1)",tenant,wh);
     await query("INSERT INTO hybrid.listing(tenant,branch,product,visible) VALUES($1,'one',$2,true)",tenant,id);
     const snapshot=async()=>({physical:(await query("SELECT quantity_on_hand::float8 qty,quantity_reserved::float8 held FROM shop_inventory WHERE product_id=$1 ORDER BY warehouse_id=$2 DESC",id,wh)),online:(await scoped(worker,s,c=>catalogue(c)))[0].available});
     const before=await snapshot();
     await S.shifts.startShift(tenant,shop.cashier,till,0);
     const sale=await sellLines(S.shop,shop,[[id,1,180]],{terminalId:till,branchId:branch});
     const sold=await snapshot();
     await returnLines(S.returns,S.db,shop,sale,'CASH',[[id,1]],'FULL');
     const returned=await snapshot();
     const moves=await query("SELECT type,quantity,CASE WHEN warehouse_id=$1 THEN 'designated' ELSE 'other' END store FROM shop_inventory_movements WHERE product_id=$2 ORDER BY created_at",wh,id);
     console.log('TRACE5',JSON.stringify({mode,linked,code,before,sold,returned,moves}));
     expect(before.online).toBe('9');expect(sold.online).toBe('8');
     expect(moves.at(-1)).toMatchObject({type:'SaleReturn',store:'designated'});
     expect(returned).toEqual(before);
   }
 }finally{await S.db.close();await lab.shutdown()}
});
