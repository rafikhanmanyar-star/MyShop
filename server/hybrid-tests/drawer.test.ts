import {mapSyntheticExpenses} from '../services/corrections/test/kit.js';
import { buildSalePayload } from '../../client/src/components/shop/pos/state/buildSalePayload';
import { replayTenders } from '../services/corrections/saleLines.js';
import { beforeAll, afterAll, describe, it, vi, expect } from 'vitest';
import { resolve } from 'node:path';
import { createShop, services, correct, user, purchase, accountNet, assertBooks } from '../services/corrections/test/kit.js';
import { returnLines, sellLines, terminal } from '../services/corrections/test/saleKit.js';

const env = process.env;
describe.skipIf(!env.GA_TEST_DB)('Overnight drawer', () => {
  let S: Awaited<ReturnType<typeof services>>;
  beforeAll(async () => {
    const name = env.GA_TEST_DB!;
    expect(name).toMatch(/^group_a_(simple|network)$/);
    expect(env.PGHOST).toBe('127.0.0.1');
    expect(env.PGUSER).toBe('proof_root');
    expect(env.PROOF_DATA_DIR).toMatch(/myshop-hybrid-synth-[a-f0-9]{32}/);
    env.DATABASE_URL = 'postgresql://proof_root:'+env.PGPASSWORD+'@127.0.0.1:'+env.PGPORT+'/'+name;
    const db = (await import('../services/databaseService.js')).getDatabaseService();
    expect(resolve((await db.query('show data_directory'))[0].data_directory)).toBe(resolve(env.PROOF_DATA_DIR!));
    await (await import('../scripts/run-migrations.js')).runMigrations();
    S = await services();
    env.MYSHOP_MODE=env.MYSHOP_EDITION==='simple'?'simple':'network-main';
    env.MYSHOP_HYBRID_ENABLED='true';
    await S.db.query('CREATE SCHEMA IF NOT EXISTS hybrid');
    await S.db.query('CREATE TABLE hybrid.receipts(tenant text,branch text,id uuid,receipt uuid,tenant_id text,shift_id text,actor text,amount bigint CHECK(amount>0), received timestamptz DEFAULT now(), PRIMARY KEY(tenant,branch,receipt))');
  });
  afterAll(async () => { await S?.db.close(); });


  it('R4-03 uses one authorized branch for cost, stock, cash variance and reports',async()=>{
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    for(const tag of ['A','B']){
      const shop=await createShop(S.db,'scope'+tag);
      const tenantId=shop.tenantId;
      const branches:string[]=[];
      const exec=(sql:string,...args:any[])=>S.db.query(sql,[tenantId,...args]);
      await exec("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
      for(const i of [1,2]){
        const counter=await terminal(S.db,shop);
        const branch=(await exec('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',counter))[0].branch_id;
        branches.push(branch);
        const product=await shop.product('Scope '+i,100);
        await exec("INSERT INTO shop_warehouses(id,tenant_id,name,code) VALUES($2,$1,$3,$3)",branch,'Branch'+i);
        await exec("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) VALUES($1,$2,$3,$4)",branch,product,i+1);
        await exec(`INSERT INTO shop_inventory_movements(tenant_id,warehouse_id,product_id,type,quantity,unit_cost,created_at)
          VALUES($1,$2,$3,'Purchase',$4,100,'2026-12-19 08:00')`,branch,product,i+1);
        const [sale]=await exec(`INSERT INTO shop_sales(tenant_id,sale_number,subtotal,tax_total,grand_total,payment_method,created_at,branch_id)
          VALUES($1,$2,600,0,600,'Cash','2026-12-19 14:00',$3) RETURNING id`,crypto.randomUUID(),branch);
        await exec(`INSERT INTO shop_sale_items(tenant_id,sale_id,product_id,quantity,unit_price,subtotal,unit_cost_at_sale)
          VALUES($1,$2,$3,$4,200,600,100)`,sale.id,product,i===1?1:3);
        await exec(`INSERT INTO cashier_shifts(tenant_id,cashier_id,terminal_id,opening_time,closing_time,opening_cash,status,variance_amount)
          VALUES($1,$2,$3,'2026-12-19 10:00','2026-12-19 16:00',0,'closed',$4)`,shop.cashier,counter,i*7);
      }
      const read=(category:string,slug:string,branchId:string|null)=>reportSnapshot(category,slug,{tenantId,dateFrom:'2026-12-19',dateTo:'2026-12-19',branchId,limit:500,offset:0});
      const a=(await read('inventory','inventory-turnover',branches[0])).rows;
      const all=(await read('inventory','inventory-turnover',null)).rows;
      const variances=(await read('cash_shift','cash-difference-report',branches[0])).rows.map(row=>row[2]);
      if(env.R2_SALES)(await import('node:fs')).appendFileSync(env.R2_SALES+'.scope',JSON.stringify({edition:env.MYSHOP_EDITION,tag,a,all,variances})+'\n');
      expect.soft(a).toEqual([[100,200,0.5]]);
      expect.soft(all).toEqual([[400,500,0.8]]);
      expect.soft(variances).toEqual([7]);
      await exec('INSERT INTO users_branches(user_id,branch_id) SELECT id,$3 FROM users WHERE tenant_id=$1 AND id=$2',shop.accountant,branches[0]);
      const express=(await import('express')).default;
      const app=express();
      app.use((req:any,_res,next)=>{Object.assign(req,{user:{role:'accountant'},userRole:'accountant',userId:shop.accountant,tenantId});next()});
      app.use('/reports',(await import('../api/routes/reports.js')).default);
      const listener=app.listen(0,'127.0.0.1');
      await new Promise<void>(done=>listener.once('listening',done));
      try{
        const url='http://127.0.0.1:'+(listener.address() as any).port+'/reports/';
        const get=(path:string,branch='')=>fetch(url+'data/'+path+'?from=2026-12-19&to=2026-12-19&branchId='+branch);
        expect((await get('inventory/inventory-turnover',branches[0])).status).toBe(200);
        expect.soft((await get('inventory/inventory-turnover',branches[1])).status).toBe(403);
        for(const route of ['executive-summary?from=2026-12-19&to=2026-12-19&branchId='+branches[0],'templates','filter-presets'])
          expect((await fetch(url+route)).status).toBe(403);
        expect.soft((await get('financial/accounts-payable-aging')).status).toBe(403);
        expect.soft((await get('suppliers/outstanding-payables',branches[0])).status).toBe(403);
        await exec("UPDATE users SET role='pos_cashier' WHERE tenant_id=$1 AND id=$2",shop.accountant);
        expect.soft((await get('inventory/inventory-turnover',branches[0])).status).toBe(403);
      }finally{listener.closeAllConnections();await new Promise<void>(done=>listener.close(()=>done()))}
    }
  });

  it('R3 PG snapshot and worker failures never publish partial payables',async()=>{
    const {db}=S;
    const log=(...e:unknown[])=>{if(env.R2_SALES) require('node:fs').appendFileSync(env.R2_SALES+'.pg',e.join(' ')+'\n')};
    const s=await createShop(db,'pgexport'),tenantId=s.tenantId;
    const {reportSnapshot,resultToCsv}=await import('../services/reporting/reportQueryRunner.js');
    const {processOneReportExportJob}=await import('../services/reporting/reportExportWorker.js');
    const jobs=(await import('../services/reporting/reportingPersistenceService.js')).getReportingPersistenceService();
    const fs=await import('node:fs');
    await db.query("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1",[tenantId]);
    const p={tenantId,dateFrom:'2026-12-20',dateTo:'2026-12-20',limit:500,offset:0};
    const add=async(lo:number,hi:number)=>db.query(`INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,bill_date,total_amount,balance_due,is_posted)
      SELECT $1,$2,'PB-'||i,'2026-12-19 08:00',1,1,true FROM generate_series($3::int,$4::int) i`,[tenantId,s.vendorId,lo,hi]);
    let n=0;
    const paths=[['financial','accounts-payable-aging'],['suppliers','outstanding-payables']];
    for(const count of [0,1,499,500,501,5001]){
      if(count)await add(n,count-1);
      n=count;
      for(const [category,slug] of paths){
        const start=Date.now();
        const table=await reportSnapshot(category,slug,p);
        expect(new Set(table.rows.map(r=>r[1]))).toEqual(new Set(Array.from({length:n},(_,i)=>'PB-'+i)));
        expect(table.rows.reduce((sum,r)=>sum+Number(r[2]),0)).toBe(n);
        expect(table.total).toBe(n);
        log('R3-READ',slug,n,Date.now()-start,'ms',process.memoryUsage().rss,'rss');
        expect((await reportSnapshot(category,slug,{...p,dateFrom:'2026-12-18',dateTo:'2026-12-18'})).total).toBe(0);
      }
    }
    const real=db.query.bind(db);
    for(const [reportCategory,reportSlug] of paths){
      for(const fail of [0,500,5000,-1]){
        const job=await jobs.createExportJob({tenantId,userId:s.owner,format:'csv',
          payload:{reportCategory,reportSlug,format:'csv',dateFrom:p.dateFrom,dateTo:p.dateTo}});
        const seen:number[]=[];
        const spy=vi.spyOn(db,'query').mockImplementation(async (sql,args)=>{
          if(sql.includes('FROM purchase_bills pb')&&sql.includes('OFFSET')){
            seen.push(args!.at(-1));
            if(args!.at(-1)===fail)return real('SELECT 1/0');
          }
          return real(sql,args);
        });
        try{expect(await processOneReportExportJob()).toBe(true)}finally{spy.mockRestore()}
        const row=await jobs.getExportJob(tenantId,s.owner,'admin',job.id);
        const path=resolve('uploads','exports',tenantId,job.id+'.csv');
        log('R3-JOB',reportSlug,fail,row.status,seen.join(','),fs.existsSync(path));
        expect(row.status).toBe(fail<0?'completed':'failed');
        expect(fs.existsSync(path)).toBe(fail<0);
        expect(seen[0]).toBe(0);
        expect(await jobs.getExportJob(tenantId,s.accountant,'accountant',job.id)).toBeNull();
        if(fail>=0){expect(row.file_path).toBeNull();expect(seen.at(-1)).toBe(fail)}
        else {
          const csv=fs.readFileSync(path,'utf8').trim().split('\n');
          expect(csv.length).toBe(n+1);
          expect(new Set(csv.slice(1).map(line=>line.split(',')[1])).size).toBe(n);
          if(env.R2_SALES)fs.copyFileSync(path,env.R2_SALES+'.'+env.MYSHOP_EDITION+'.'+reportSlug+'.csv');
          fs.unlinkSync(path);
        }
        expect(await processOneReportExportJob()).toBe(false);
      }
    }
    if(env.R2_SALES)for(const stop of ['before','after']){
      const row=await jobs.createExportJob({tenantId,userId:s.owner,format:'csv',
        payload:{reportCategory:'financial',reportSlug:'accounts-payable-aging',format:'csv',dateFrom:p.dateFrom,dateTo:p.dateTo}});
      const {spawn}=await import('node:child_process');
      const child=spawn(process.execPath,['--import','tsx','hybrid-tests/interrupt-export.mjs'],{
        windowsHide:true,stdio:'ignore',env:{...env,R4_JOB:row.id,R4_STOP:stop}});
      const exit=await new Promise<number|null>((done,fail)=>{
        const timer=setTimeout(()=>child.kill(),20000);
        child.once('exit',code=>{clearTimeout(timer);done(code)});
        child.once('error',fail);
      });
      expect(exit).toBe(stop==='before'?81:82);
      const dir=resolve('uploads','exports',tenantId);
      const files=()=>fs.readdirSync(dir).filter(x=>x.startsWith(row.id+'.csv'));
      expect(files()).toHaveLength(1);
      expect((await jobs.getExportJob(tenantId,s.owner,'admin',row.id)).status).toBe('pending');
      expect(await processOneReportExportJob()).toBe(true);
      expect(await processOneReportExportJob()).toBe(false);
      expect(files()).toEqual([row.id+'.csv']);
      expect(fs.readFileSync(resolve(dir,row.id+'.csv'),'utf8').trim().split('\n')).toHaveLength(5002);
      log('R4-RECOVERY',stop,exit,'pending, recovered, one file, 5001 rows');
    }
    const express=(await import('express')).default;
    const app=express();app.use(express.json());
    // Authentication adapter supplies only the current fixture identity. Actual edition router and role checks.
    let role='admin',branchId:string|null=null,scope=tenantId;
    app.use((req:any,_res,next)=>{Object.assign(req,{user:{role},userRole:role,userId:role==='accountant'?s.accountant:role==='pos_cashier'?s.cashier:s.owner,tenantId:scope,branchId});next()});
    app.use('/reports',(await import('../api/routes/reports.js')).default);
    const listener=app.listen(0,'127.0.0.1');
    await new Promise<void>(done=>listener.once('listening',done));
    const url='http://127.0.0.1:'+(listener.address() as any).port+'/reports';
    try{
      const {items}=await (await fetch(url+'/catalog')).json();
      expect(items.length).toBeGreaterThan(40);
      const asOf='?from=2026-12-19&to=2026-12-20';
      const access=[] as any[];
      for(const item of items){
        const path='/data/'+item.category+'/'+item.slug;
        role='pos_cashier';
        const denied=await fetch(url+path+asOf);
        expect(denied.status,path).toBe(403);
        await denied.text();
        role='admin';
        const invalid=await fetch(url+path+'?from=2026-12-21&to=2026-12-20');
        expect(invalid.status,path).toBe(400);
        await invalid.text();
        if(item.category==='audit'){
          role='accountant';
          expect((await fetch(url+path+asOf)).status).toBe(403);
        }
        access.push({path,cashier:403,ownerReversedDates:400,accountant:item.category==='audit'?403:undefined});
      }
      for(role of ['pos_cashier','accountant','admin']){
        const response=await fetch(url+'/audit/summary'+asOf);
        expect(response.status).toBe(role==='admin'?200:403);
        await response.text();
      }
      const auditor=(await import('../services/reporting/reportingAuditService.js')).getReportingAuditService();
      const broken=vi.spyOn(auditor,'getAuditSummary').mockRejectedValueOnce(Error('internal'));
      try{
        const result=await fetch(url+'/audit/summary'+asOf);
        expect(result.status).toBe(503);
        expect(await result.text()).not.toMatch(/internal|suspicious/);
      }finally{broken.mockRestore()}
      expect((await (await fetch(url+'/audit/summary'+asOf)).json()).checksComplete).toBe(true);
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.access',JSON.stringify({edition:env.MYSHOP_EDITION,access,audit:['cashier 403','accountant 403','owner 200','503 redacted','recovered']})+'\n');
      const template={name:'Synthetic sales',moduleKey:'sales',definition:{fields:['sale_id','line_total']}};
      const save=(body:any)=>fetch(url+'/templates',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const res=await save(template);
      expect(res.status).toBe(201);
      const templateId=(await res.json()).id;
      const saved=await (await fetch(url+'/templates')).json();
      expect(saved.items.find((r:any)=>r.id===templateId)).toMatchObject(template);
      expect((await save({...template,definition:{fields:['unknown']}})).status).toBe(400);
      expect((await save({...template,definition:{fields:['sale_id'],join:'unsupported'}})).status).toBe(400);
      scope=crypto.randomUUID();
      expect((await save({...template,id:templateId})).status).toBe(404);
      scope=tenantId;
      for(const [reportCategory,reportSlug] of paths){
        const path=url+'/data/'+reportCategory+'/'+reportSlug+'?from='+p.dateFrom+'&to='+p.dateTo+'&complete=1';
        for(const fail of [0,500]){
          const spy=vi.spyOn(db,'query').mockImplementation(async(sql,args)=>
            sql.includes('FROM purchase_bills pb')&&args?.at(-1)===fail?real('SELECT 1/0'):real(sql,args));
          try{
            const res=await fetch(path);expect(res.status).toBe(500);
            const error=await res.json();expect(error.error).toContain('Retry');expect(error.rows).toBeUndefined();
          }finally{spy.mockRestore()}
        }
        const recovered=await (await fetch(path)).json();
        expect(recovered.rows).toHaveLength(5001);
        role='pos_cashier';expect((await fetch(path)).status).toBe(403);role='admin';
        const queued=await fetch(url+'/exports',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({format:'csv',reportCategory,reportSlug,from:p.dateFrom,to:p.dateTo})});
        expect(queued.status).toBe(202);
        const job=(await queued.json()).id;
        const link=url+'/exports/'+job+'/download';
        expect((await fetch(link)).status).toBe(409);
        expect(await processOneReportExportJob()).toBe(true);
        branchId='other';expect((await fetch(link)).status).toBe(403);branchId=null;
        scope=crypto.randomUUID();expect((await fetch(link)).status).toBe(404);scope=tenantId;
        role='pos_cashier';expect((await fetch(link)).status).toBe(403);role='admin';
        const download=await fetch(link);
        expect(download.status).toBe(200);
        const csv=await download.text();
        expect(csv.trim().split('\n')).toHaveLength(5002);
        expect(csv.trim()).toBe(resultToCsv(recovered).trim());
        fs.unlinkSync(resolve('uploads','exports',tenantId,job+'.csv'));
        log('R3-HTTP',reportSlug,'first, later 500; retry 5001; pending 409, branch 403, tenant 404, role 403, CSV equal');
      }
    }finally{
      listener.closeAllConnections();
      await new Promise<void>(done=>listener.close(()=>done()));
    }
    let changed=false;
    const outside=new (await import('../services/databaseService.js')).DatabaseService(env.DATABASE_URL!);
    const spy=vi.spyOn(db,'query').mockImplementation(async(sql,args)=>{
      if(!changed&&sql.includes('FROM purchase_bills pb')&&args?.at(-1)===500){
        changed=true;
        await outside.query("DELETE FROM purchase_bills WHERE tenant_id=$1 AND bill_number='PB-5'",[tenantId]);
        await outside.query("UPDATE purchase_bills SET balance_due=2 WHERE tenant_id=$1 AND bill_number='PB-6'",[tenantId]);
        await outside.query("INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,total_amount,balance_due,bill_date,is_posted) VALUES($1,$2,'Inserted',4,4,'2026-12-19',true)",[tenantId,s.vendorId]);
      }
      return real(sql,args);
    });
    try{
      const {rows}=await reportSnapshot('financial','accounts-payable-aging',p);
      expect(changed).toBe(true);
      expect(rows.every(r=>r[2]===1)).toBe(true);
      expect(rows.some(r=>r[1]==='PB-5')).toBe(true);
    } finally { spy.mockRestore();await outside.close() }
    expect((await reportSnapshot('financial','accounts-payable-aging',p)).rows.some(r=>r[1]==='Inserted')).toBe(true);
  },90000);

  it('R6 supplier and attachment role boundaries, missing file and clean retry',async()=>{
    const {id,s}=await fixture(0);
    const fs=await import('node:fs');
    const dir=resolve(env.PROOF_DATA_DIR!,'..','attachment-test-'+crypto.randomUUID());
    expect(dir).toMatch(/myshop-hybrid-synth-[a-f0-9]{32}/);
    const express=(await import('express')).default;
    const app=express();
    let role='pos_cashier';
    app.use(express.json());
    app.use((req:any,_res,next)=>{Object.assign(req,{tenantId:id,userId:role==='admin'?s.owner:role==='accountant'?s.accountant:s.cashier,userRole:role,user:{role,userId:role==='admin'?s.owner:s.cashier}});next()});
    app.use('/expenses',(await import('../api/routes/expenses.js')).default);
    app.use('/procurement',(await import('../api/routes/procurement.js')).default);
    const listener=app.listen(0,'127.0.0.1');
    await new Promise<void>(done=>listener.once('listening',done));
    const url='http://127.0.0.1:'+(listener.address() as any).port;
    const send=(include:boolean)=>{
      const data=new FormData();
      if(include)data.append('attachment',new Blob(['synthetic receipt'],{type:'text/plain'}),'receipt.txt');
      return fetch(url+'/expenses/upload-attachment',{body:data,method:'POST'});
    };
    const ledger=()=>fetch(url+'/procurement/supplier-ledger?supplierId='+s.vendorId);
    const fingerprint=async()=>S.db.query(`SELECT (SELECT count(*) FROM expenses WHERE tenant_id=$1) expenses,
      (SELECT count(*) FROM journal_entries WHERE tenant_id=$1) entries,
      (SELECT count(*) FROM supplier_payments WHERE tenant_id=$1) payments`,[id]);
    const before=await fingerprint();
    const tmp=vi.spyOn(process,'cwd').mockReturnValue(dir);
    try{
      expect((await ledger()).status).toBe(403);
      expect((await send(true)).status).toBe(403);
      role='accountant';
      expect((await ledger()).status).toBe(200);
      expect((await send(false)).status).toBe(400);
      expect(fs.existsSync(dir)).toBe(false);
      role='admin';
      const response=await send(true);
      expect(response.status).toBe(200);
      const location=(await response.json()).attachmentUrl;
      expect(location).toMatch(/^\/uploads\/expense\/expense-[\d-]+\.txt$/);
      expect(fs.readdirSync(resolve(dir,'uploads/expense'))).toHaveLength(1);
      expect(fs.readFileSync(dir+location,'utf8')).toBe('synthetic receipt');
      expect((await ledger()).status).toBe(200);
      role='pos_cashier';
      expect((await ledger()).status).toBe(403);
      expect(await fingerprint()).toEqual(before);
      if(env.R2_SALES)fs.appendFileSync(env.R2_SALES+'.attachment',JSON.stringify({
        edition:env.MYSHOP_EDITION,before,after:await fingerprint(),ledger:[403,200,200,403],file:[403,400,200],files:1})+'\n');
      role='admin';
      const uploadPhoto=async(bad=false)=>{
        const data=new FormData();
        const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kIhYAAAAASUVORK5CYII=','base64');
        data.append('attachment',new Blob([bad?'not an image':image],{type:'image/png'}),'receipt.png');
        return fetch(url+'/expenses/upload-attachment?receipt=1',{body:data,method:'POST'});
      };
      expect((await uploadPhoto(true)).status).toBe(400);
      const image=(await (await uploadPhoto()).json()).attachmentUrl;
      expect(image).toMatch(/^\/uploads\/expense\/\.r8-/);
      expect((await (await uploadPhoto()).json()).attachmentUrl).toBe(image);
      expect(fs.readdirSync(resolve(dir,'uploads/expense'))).toHaveLength(2);
      await mapSyntheticExpenses(S,id);
      const acc=(await S.db.query("SELECT id FROM accounts WHERE tenant_id=$1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1",[id]))[0].id;
      const key=crypto.randomUUID();
      const save=(attachmentUrl:string)=>fetch(url+'/expenses',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
        body:JSON.stringify({accountId:acc,amount:25,paymentAccountId:s.bankId,expenseDate:new Date().toISOString().slice(0,10),payeeName:'Electric Co',referenceNumber:'LAB-8',attachmentUrl})});
      role='pos_cashier';
      expect((await save(image)).status).toBe(403);
      role='admin';
      expect((await save(image.replace('.r8-','.r8-foreign'))).status).toBe(400);
      expect(await fingerprint()).toEqual(before);
      const posted=await save(image);
      const first=await posted.json();
      expect(first.error).toBeUndefined();
      expect(posted.status).toBe(201);
      expect((await (await save(image)).json()).id).toBe(first.id);
      const loaded=await (await fetch(url+'/expenses/'+first.id)).json();
      expect(loaded).toMatchObject({payeeName:'Electric Co',referenceNumber:'LAB-8',amount:25,attachmentUrl:image,journalEntryId:first.journalEntryId});
      const result=await fetch(url+'/expenses/'+first.id+'?receipt=1');
      expect(result.status).toBe(200);
      expect(Buffer.from(await result.arrayBuffer())).toEqual(fs.readFileSync(dir+image));
      expect(await S.db.query("SELECT id FROM expenses WHERE tenant_id=$1 AND reference_number='LAB-8'",[id])).toHaveLength(1);
      const journal=await S.db.query("SELECT sum(debit)::float8 dr,sum(credit)::float8 cr FROM ledger_entries WHERE tenant_id=$1 AND journal_entry_id=$2",[id,first.journalEntryId]);
      expect(journal).toEqual([{dr:25,cr:25}]);
      if(env.R2_SALES)fs.appendFileSync(env.R2_SALES+'.expense',JSON.stringify({edition:env.MYSHOP_EDITION,amount:25,payee:loaded.payeeName,
        role:'admin adapter under real role guard',denied:403,badScope:400,uploadCopies:1,posts:1,readback:true,journal})+'\n');
    }finally{
      tmp.mockRestore();
      listener.closeAllConnections();
      await new Promise<void>(done=>listener.close(()=>done()));
    }
  });

  it('R6-02 PostgreSQL thresholds and signed audit screens',async()=>{
    const s=await createShop(S.db,'rates6'),tenantId=s.tenantId;
    const t=await terminal(S.db,s);
    const sql=(query:string,...args:any[])=>S.db.query(query,[tenantId,...args]);
    await sql("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
    const [{branch_id:branch}]=await sql('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',t);
    const {getReportingAuditService}=await import('../services/reporting/reportingAuditService.js');
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const seed=async(date:string,v:number,n:number,actor:string|null,method='Cash')=>{
      await sql(`INSERT INTO shop_sales(tenant_id,sale_number,subtotal,tax_total,grand_total,payment_method,created_at,branch_id,user_id,status)
        SELECT $1,$2::text || i,10,0,10,$3,$4::timestamp,$5,$6,CASE WHEN i<=$7 THEN 'Void' ELSE 'Completed' END
        FROM generate_series(1,$8::integer) i`,crypto.randomUUID(),method,date+' 12:00',branch,actor,v,n);
    };
    for(const [d,v,n] of [[15,1,20],[16,1,16],[17,2,25],[18,1,12],[19,0,20]]){
      const date='2026-12-'+d;
      await seed(date,v,n,s.owner);
      if(d===19){
        await seed(date,1,12,s.owner,'Hybrid COD');
        await seed(date,1,16,null,'Hybrid COD');
        await seed(date,1,20,null);
      }
      const p={tenantId,branchId:branch,dateFrom:date,dateTo:date,limit:500,offset:0};
      const service=getReportingAuditService();
      const summary=await service.getAuditSummary(p);
      const detail=await reportSnapshot('audit','suspicious-activity-detection',p);
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.audit',JSON.stringify({
        edition:env.MYSHOP_EDITION,date,summary:summary.suspicious,rows:detail.rows})+'\n');
      expect(summary.voidTransactions.count).toBe(d===19?3:v)
      expect(detail.rows.length).toBe(d===19?2:Number(v*20>n));
      expect.soft(summary.suspicious.length).toBe(d===19?2:Number(v*20>n)+Number(v*100>n*8));
      expect((await service.getAuditSummary({...p,branchId:'absent'})).suspicious).toHaveLength(0);
    }
    await r5Tour(s,t,'audit');
  },150000);

  async function r5Tour(shop:any,t:string,kind:string,items?:Record<string,any[]>,change?:()=>Promise<void>) {
    if(!env.R5_TOUR)return;
    const tenant=shop.tenantId;
    const [row]=await S.db.query("SELECT branch_id FROM shop_terminals WHERE id=$1 AND tenant_id=$2",[t,tenant]);
    const branch=row.branch_id,device=crypto.randomUUID();
    if(env.MYSHOP_EDITION==='network')await S.db.query("INSERT INTO shop_terminals(tenant_id,branch_id,name,code,device_id) VALUES($1,$2,'Main PC','T-MAIN-01',$3)",[tenant,branch,device]);
    const saved=env.JWT_SECRET;
    env.JWT_SECRET=crypto.randomUUID();
    env.CLIENT_DIST_PATH=resolve('../client/dist-standalone');
    const {createApp}=await import('../api/app.js');
    const app=createApp();
    app.locals.reportWarehouse={tenant,branch,warehouse:shop.warehouseId};
    const listener=app.listen(0,'127.0.0.1');
    try{
      await new Promise<void>(done=>listener.once('listening',done));
      const port=(listener.address() as any).port;
      const login=(await import('../services/corrections/test/kit.js')).PASSWORD;
      const exercise=(await import('node:module')).createRequire(import.meta.url)('./round5-ui.cjs');
      const params={base:'http://127.0.0.1:'+port,tenant,branch,mode:env.MYSHOP_EDITION,device,login,change,dir:env.R5_TOUR,kind,items};
      if(kind==='calendar'){
        for(const zone of ['Asia/Karachi','UTC','America/Los_Angeles']){
          await exercise({...params,kind:'calendar-'+zone.replace('/','-'),items:{...items,zone}});
        }
      }else await exercise(params);
    }finally{
      listener.closeAllConnections();await new Promise<void>(done=>listener.close(()=>done()));
      if(saved===undefined)delete env.JWT_SECRET;else env.JWT_SECRET=saved;
    }
  }
  async function fixture(opening=1650){
    const s=await createShop(S.db,'drawer');
    const t=await terminal(S.db,s), id=s.tenantId;
    const milk=await s.product('Milk',60), tea=await s.product('Tea',130);
    const bill=await purchase(S.procurement,s,[{productId:milk,qty:12,cost:60},{productId:tea,qty:10,cost:130}]);
    const a=await S.shifts.startShift(id,s.cashier,t,opening);
    const stats=()=>S.shifts.getShiftStats(id,a.id);
    const cash=(amount:number)=>({method:'Cash',amount,bankAccountId:s.cashId});
    const card=(amount:number)=>({method:'Card',amount,bankAccountId:s.bankId});
    const sale=(pay:ReturnType<typeof cash>[])=>sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:a.id,terminalId:t,pay});
    const linked=async()=>Number((await S.db.query('SELECT balance FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2',[id,s.cashId]))[0].balance);
    return {bill,s,id,t,milk,tea,a,stats,cash,card,sale,linked};
  }
  it('Round 2 persists mapped budgets, edits and rejects unmapped replacement atomically',async()=>{
    const {s,milk,id}=await fixture(0);
    const last=await s.product('Last pack',45), customer=crypto.randomUUID();
    await S.db.query("UPDATE shop_products SET retail_price=CASE WHEN id=$2 THEN 180 ELSE 90 END WHERE tenant_id=$1 AND id IN ($2,$3)",[id,milk,last]);
    await S.db.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$2,'Synthetic budget','03000000000','MOBILE')",[customer,id]);
    await S.db.query("INSERT INTO mobile_customers(id,tenant_id,name,phone) VALUES($1,$2,'Synthetic budget','03000000000')",[customer,id]);
    const api=(await import('../services/budgetService.js')).getBudgetService();
    const save=(n:number,type:'Fixed'|'Flexible',productId=last,controls={})=>api.createOrUpdateBudget(id,customer,{month:12,year:2026,type,...controls,
      items:[{productId:milk,plannedQuantity:10},{productId,plannedQuantity:n}]});
    const plan=await save(5,'Fixed');
    expect(plan.total_budget_amount).toBe(2250);
    const read=()=>api.getBudgetDetail(id,plan.id);
    expect((await read())?.budget_type).toBe('Fixed');
    await expect(save(6,'Flexible')).rejects.toThrow(/Reopen/)
    const fixed=await save(6,'Fixed',last,{revision:plan.revision,saveOverTarget:true})
    expect(fixed).toMatchObject({planned:2340,total_budget_amount:2250})
    const monthly=await api.getMonthlySummary(id,customer,12,2026)
    expect(monthly).toMatchObject({totalPlanned:2340,totalBudget:2250,actualAvailable:false})
    await expect(save(6,'Flexible',last,{revision:fixed.revision})).rejects.toThrow(/Confirm/)
    const switched=await save(6,'Flexible',last,{revision:fixed.revision,confirmation:{action:'switch',previous:2250,next:2340}})
    expect(switched.id).toBe(plan.id);
    await expect(save(9,'Fixed',crypto.randomUUID(),{revision:switched.revision})).rejects.toThrow('Keep your draft');
    const final=await read();
    expect(final?.budget_type).toBe('Flexible');
    expect(Number(final?.total_budget_amount)).toBe(2340);
    expect(final?.items).toHaveLength(2);
    expect((await api.getMonthlySummary(id,customer,12,2026))?.budgetId).toBe(plan.id);
    expect(await api.getBudgetDetail(crypto.randomUUID(),plan.id)).toBeNull();
    expect(await api.getBudgets(id,crypto.randomUUID())).toEqual([]);
    expect(+(await S.shop.getAdjustmentLots(id,milk,s.warehouseId))[0].quantity_remaining).toBe(12);
  });
  it('Round 2 inventory confirms selected lot and refuses stale allocation atomically',async()=>{
    const {s,milk,id}=await fixture(0);
    const lots=()=>S.shop.getAdjustmentLots(id,milk,s.warehouseId);
    const [lot]=await lots();
    expect(+lot.quantity_remaining).toBe(12);
    const key=crypto.randomUUID();
    const adjust=(firstLot:string)=>S.shop.adjustInventory(id,{productId:milk,warehouseId:s.warehouseId,
      quantity:-1,type:'Adjustment',referenceId:key,reason:'Reconciliation',userId:s.owner,expectedOnHand:12,firstLot});
    await expect(adjust(crypto.randomUUID())).rejects.toThrow(/Batch changed/);
    expect(+(await lots())[0].quantity_remaining).toBe(12);
    await adjust(lot.id);
    await adjust(lot.id);
    expect(+(await lots())[0].quantity_remaining).toBe(11);
    expect(await S.shop.getAdjustmentLots(crypto.randomUUID(),milk,s.warehouseId)).toHaveLength(0);
  });
  it('Round 2 receipt register reads posted cost and channel, stable across pages',async()=>{
    const {id,sale,cash}=await fixture(0);
    await sale([cash(500)]);
    await sale([cash(430)]);
    const {runReportDataQuery,resultToCsv}=await import('../services/reporting/reportQueryRunner.js');
    const load=(offset:number,branchId?:string)=>runReportDataQuery('sales','receipt-register',
      {tenantId:id,dateFrom:'2020-01-01',dateTo:'2099-01-01',limit:1,offset,branchId});
    const first=await load(0),next=await load(1);
    expect(first.columns[0],JSON.stringify(first.rows)).toBe('Time');
    expect(first.rows[0].slice(2)).toEqual(['Counter','Cash','Completed',430]);
    expect(first.notes?.[0]).toContain('480.00');
    expect(next.rows[0][1]).not.toEqual(first.rows[0][1]);
    expect((await load(0,crypto.randomUUID())).rows).toHaveLength(0);
    expect(resultToCsv(first)).toContain('Counter,Cash,Completed,430');
  });
  it('Round 2 D02-06 lost receipt acknowledgement and retransmit',async()=>{
    const {pay,evidence,stats}=await handovers();
    const key=crypto.randomUUID();
    const send=async()=>{await pay(200,key); throw Error('simulated lost response')};
    await expect(send()).rejects.toThrow(/lost response/);
    await expect(pay(200,key)).rejects.toThrow(/duplicate/i);
    expect(await evidence()).toEqual([50200,200,1]);
    expect((await stats()).expectedCash).toBe(200);
  });
  if(env.MYSHOP_EDITION==='simple') it('Round 2 test-only held sale pins net cash and protects old Z',async()=>{
    const {s,id,t,a,milk,tea,cash,card,linked}=await fixture(0);
    const {findHeld,getHeldSalesService}=await import('../services/heldSalesService.js');
    await S.shifts.closeShift(id,a.id,{closingCashActual:0});
    const snap=async()=>(await S.db.query('SELECT z_snapshot::text z FROM cashier_shifts WHERE tenant_id=$1 AND id=$2',[id,a.id]))[0].z;
    const original=await snap();
    const number='SALE-OFF-'+crypto.randomUUID();
    const send=()=>S.shop.createSale(id,{saleNumber:number,userId:s.cashier,userRole:'pos_cashier',terminalId:t,shiftId:a.id,
      items:[{productId:milk,quantity:1,unitPrice:180,subtotal:180},{productId:tea,quantity:1,unitPrice:250,subtotal:250}],
      subtotal:430,discountTotal:0,taxTotal:0,grandTotal:430,totalPaid:500,changeDue:70,
      paymentMethod:'Multiple',paymentDetails:[cash(300),card(200)],createdAt:new Date().toISOString()} as any);
    env.MYSHOP_TEST_HELD_SALE_REVIEW='1';
    try{
      await expect(send()).rejects.toThrow();
      const held=await findHeld(S.db,id,number);
      expect(held?.status).toBe('held');
      expect(await linked()).toBe(50000);
      const next=await S.shifts.startShift(id,s.cashier,t,0);
      const input={mode:'drawer' as const,shiftId:next.id,reason:'test recovered cash',actor:{id:s.owner,role:'admin'}};
      await expect(getHeldSalesService().post(id,held.id,{...input,actor:{id:s.cashier,role:'pos_cashier'}})).rejects.toThrow(/owner/);
      await getHeldSalesService().post(id,held.id,input);
      expect(await send()).toMatchObject({duplicate:true});
      expect(await linked()).toBe(50230);
      expect(await snap()).toBe(original);
    }finally{delete env.MYSHOP_TEST_HELD_SALE_REVIEW}
  });
  it('D01-11/12 observed drawer and exact close',async()=>{
    const {id,a,stats,sale,cash,s}=await fixture();
    for(const amount of [600,400])await S.db.query("INSERT INTO hybrid.receipts VALUES ('local','test',gen_random_uuid(),gen_random_uuid(),$1,$2,$3,$4)",[id,a.id,s.cashier,amount*100]);
    await sale([cash(500)]);
    expect((await stats()).expectedCash).toBe(3080);
    const runner=await import('../services/reporting/reportQueryRunner.js');
    const report=(slug:string)=>runner.runReportDataQuery('cash_shift',slug,{tenantId:id,dateFrom:'2020-01-01',dateTo:'2099-01-01',limit:10,offset:0});
    const x=await report('interim-shift-report-x-report');
    expect(x.rows[0]?.slice(4,8)).toEqual([3080,'Uncounted','Uncounted','open']);
    const summary=await report('cash-drawer-summary');
    expect(summary.rows[0]?.slice(7,14)).toEqual([1650,430,1000,0,0,0,3080]);
    await S.shifts.closeShift(id,a.id,{closingCashActual:3080});
    expect((await stats()).expectedCash).toBe(3080);
    expect(await accountNet(S.db,id,'81006')).toBe(0);
  });
  it.each([430,500,1000])('D01-01..03/08/09 tender %i and reversal',async(amount)=>{
    const {s,id,a,stats,sale,cash,linked}=await fixture(0);
    const ref=await sale([cash(amount)]);
    const [row]=await S.db.query('SELECT total_paid,change_due FROM shop_sales WHERE id=$1',[ref]);
    expect([+row.total_paid,+row.change_due]).toEqual([amount,amount-430]);
    expect(await accountNet(S.db,id,'11101')).toBe(430);
    expect(await linked()).toBe(50430);
    for(let i=0;i<2;i++)expect((await stats()).expectedCash).toBe(430);
    if(env.MYSHOP_EDITION==='network'){
      const preview=await S.engine.previewCorrection(id,user(s,'owner'),{entity:'sale',id:ref,action:'reverse'});
      expect(preview.blocking.map(b=>b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
      expect(await accountNet(S.db,id,'11101')).toBe(await linked()-50000);
      return;
    }
    await correct(S.engine,s,'owner','sale',ref,'reverse');
    expect((await stats()).expectedCash).toBe(0);
    expect(await linked()).toBe(50000);
  });
  async function liveReport(id:string,owner:string,report:string,ids:string[]=[]){
    if(!env.R2_SALES)return;
    const express=(await import('express')).default;
    const app=express();
    const {tenantMiddleware}=await import('../middleware/tenantMiddleware.js');
    const jwt=(await import('jsonwebtoken')).default;
    const old=env.JWT_SECRET;
    env.JWT_SECRET=crypto.randomUUID();
    const token=jwt.sign({tenantId:id,userId:owner,role:'admin'},env.JWT_SECRET,{expiresIn:'5m'});
    await S.db.query("INSERT INTO user_sessions(id,user_id,tenant_id,token,expires_at) VALUES($1,$2,$3,$4,now()+interval '5 min')",[crypto.randomUUID(),owner,id,token]);
    app.use(express.json());
    app.get('/',(_req,res)=>{res.type('html').send('<main></main>')});
    app.use(tenantMiddleware(S.db));
    app.use('/shop/reports',(await import('../api/routes/reports.js')).default);
    const listener=app.listen(0,'127.0.0.1');
    await new Promise<void>(done=>listener.once('listening',done));
    const url='http://127.0.0.1:'+(listener.address() as any).port;
    const run=(await import('node:module')).createRequire(import.meta.url)('./round4-browser.cjs');
    try{
      const {processOneReportExportJob:work}=await import('../services/reporting/reportExportWorker.js');
      const revoke=async()=>{await S.db.query("UPDATE users SET role='pos_cashier' WHERE tenant_id=$1 AND id=$2",[id,owner])};
      expect((await fetch(url+'/shop/reports/catalog')).status).toBe(401);
      if(report==='closing'){
        const read=(sid:string)=>fetch(url+'/shop/reports/data/cash_shift/shift-closing-z-report?from=2026-12-19&to=2026-12-20&closingId='+sid,{headers:{Authorization:'Bearer '+token}});
        const z=await read(ids[1]);
        expect(z.status).toBe(200);
        expect((await z.json()).businessDate).toBe('2026-12-18');
        expect((await read(ids[3])).status).toBe(404);
      }
      await run({work,url,edition:env.MYSHOP_EDITION,report,ids,token,revoke,log:env.R2_SALES});
    }finally{
      if(old===undefined)delete env.JWT_SECRET;else env.JWT_SECRET=old;
      listener.closeAllConnections();
      await new Promise<void>(done=>listener.close(()=>done()));
    }
  }

  it('R6-01 stored totals survive refusal of damaged drawer explanations',async()=>{
    const {id,s,t,a}=await fixture(1650);
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650});
    const original={"openedAt":"2026-12-21T04:12:06.630Z","closedAt":"2026-12-21T04:12:13.042Z","actual":3080,"stats":{"salesScope":{"ids":[],"top":[{"qty":3,"name":"Breakfast tea","amount":750},{"qty":4,"name":"Garden milk","amount":720}],"count":2,"total":1470,"units":7,"hybrid":1040,"counter":430,"hybridCount":1,"counterCount":1},"totalSales":430,"creditSales":0,"refundCount":0,"bankTransfer":0,"expectedCash":3080,"mobileWallet":0,"cardCollected":0,"cashCollected":430,"closingLayout":2,"drawerRefunds":0,"pettyCashUsed":0,"shiftExpenses":0,"totalItemsSold":2,"averageBillValue":430,"paymentBreakdown":[{"amount":430,"method":"cash"}],"khataCashReceived":0,"riderCashReceived":1000,"riderReceiptCount":2,"totalRefundAmount":0,"totalTransactions":1},"closing":{"actual":3080,"expected":3080,"variance":0,"handedOverTo":null,"varianceReason":null}};
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const p={tenantId:id,dateFrom:'2026-12-19',dateTo:'2026-12-20',limit:500,offset:0};
    const hash=async()=>(await S.db.query("SELECT md5(row_to_json(c)::text) h FROM cashier_shifts c WHERE tenant_id=$1 AND id=$2",[id,a.id]))[0].h;
    for(const damage of ['cashCollected','lowerRider','riderReceiptCount','riderCashReceived','amount','card','empty','scope','downgrade','space','lostLayout','lostPair','noRefund','noHybrid','control']){
      const snapshot:any=structuredClone(original);
      if(damage==='space')snapshot.stats.paymentBreakdown[0].method='card ';
        else if(damage==='lostLayout'||damage==='lostPair'){
          delete snapshot.stats.closingLayout;delete snapshot.stats.drawerRefunds;
          if(damage==='lostPair')delete snapshot.stats.riderCashReceived;
          else snapshot.stats.riderCashReceived=100;
        }
        else if(damage==='noRefund')snapshot.stats.totalRefundAmount=900;
        else if(damage==='noHybrid')Object.assign(snapshot.stats.salesScope,{hybridCount:0,count:1});
        else if(damage==='amount')snapshot.stats.paymentBreakdown[0].amount=1;
        else if(damage==='card')snapshot.stats.paymentBreakdown[0].method='card';
        else if(damage==='empty')snapshot.stats.paymentBreakdown=[];
        else if(damage==='scope')Object.assign(snapshot.stats.salesScope,{counter:1,total:1041});
        else if(damage==='downgrade'){delete snapshot.stats.closingLayout;snapshot.stats.riderCashReceived=100}
        else if(damage==='lowerRider')snapshot.stats.riderCashReceived=100;
      else if(damage!=='control')delete snapshot.stats[damage];
      await S.db.query(`UPDATE cashier_shifts SET z_snapshot=$3,z_snapshot_version=1,
        opening_time='2026-12-19 09:00',closing_time='2026-12-19 11:00',closing_cash_expected=3080,closing_cash_actual=3080
        WHERE tenant_id=$1 AND id=$2`,[id,a.id,JSON.stringify(snapshot)]);
      const before=await hash(),valid=damage==='control';
      const z=await reportSnapshot('cash_shift','shift-closing-z-report',p);
      const x=await reportSnapshot('cash_shift','interim-shift-report-x-report',p);
      const drawer=await reportSnapshot('cash_shift','cash-drawer-summary',p);
      for(const report of [z,x]){
        expect(report.closingIds).toEqual([valid?a.id:null]);
        expect(report.rows[0].slice(4,7)).toEqual([3080,3080,0]);
      }
      expect(drawer.rows[0].slice(8,14)).toEqual(valid?[430,1000,0,0,0,3080]:[null,null,null,null,null,3080]);
      if(!valid)await expect(S.shifts.getShiftStats(id,a.id)).rejects.toThrow();
      const after=await hash();
      expect(after).toBe(before);
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.damage',JSON.stringify({
        edition:env.MYSHOP_EDITION,damage,before,after,z,x,drawer})+'\n');
    }
  });

  it('R4-01 saved closing preview and print target do not change after Back',async()=>{
    const {id,s,t,a}=await fixture(1650);
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650});
    const b=await S.shifts.startShift(id,s.cashier,t,3080);
    await S.shifts.closeShift(id,b.id,{closingCashActual:3080});
    const c=await S.shifts.startShift(id,s.cashier,t,1199);
    const blank=crypto.randomUUID();
    await S.db.query(`INSERT INTO cashier_shifts(id,tenant_id,cashier_id,terminal_id,opening_time,closing_time,opening_cash,status)
      VALUES($1,$2,$3,$4,'2026-12-19 04:30','2026-12-19 05:00',997,'closed')`,[blank,id,s.cashier,t]);
    await S.db.query("UPDATE cashier_shifts SET business_date='2026-12-18' WHERE tenant_id=$1 AND id=$2",[id,b.id]);
    // Business date intentionally differs from local opening time.
    const ids=[a.id,b.id,c.id];
    for(const [i,sid] of ids.entries()){
      await S.db.query(`UPDATE cashier_shifts SET opening_time=$3,closing_time=$4 WHERE tenant_id=$1 AND id=$2`,
        [id,sid,['2026-12-19 07:48:50','2026-12-19 16:07:49','2026-12-19 22:00:00'][i],
        ['2026-12-19 11:01:39','2026-12-19 21:00:00',null][i]]);
    }
    const snapshot=async()=>S.db.query(`SELECT id,status,md5(z_snapshot::text) digest,
        (SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals,
        (SELECT count(*) FROM shop_sales WHERE tenant_id=$1) sales
        FROM cashier_shifts WHERE tenant_id=$1 ORDER BY id`,[id]);
    const before=await snapshot();
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const today=(await S.db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') as d"))[0].d;
    const params={tenantId:id,dateFrom:today,dateTo:today,limit:500,offset:0};
    const x=await reportSnapshot('cash_shift','interim-shift-report-x-report',params);
    if(today>'2026-12-20'){
      expect((await reportSnapshot('cash_shift','interim-shift-report-x-report',{...params,dateFrom:'2026-12-20',dateTo:'2026-12-20'})).rows).toEqual([]);
      expect((await reportSnapshot('cash_shift','cash-drawer-summary',params)).rows).toEqual([]);
    }
    expect(x.rows.map(r=>r.slice(4,8))).toEqual([[1199,'Uncounted','Uncounted','open']]);
    const drawer=await reportSnapshot('cash_shift','cash-drawer-summary',{...params,dateFrom:'2026-12-19'});
    expect(drawer.rows.map(r=>r[7])).toEqual([1199,3080,1650,997]);
    const saved=await reportSnapshot('cash_shift','shift-closing-z-report',{tenantId:id,dateFrom:'2026-12-19',dateTo:'2026-12-20',limit:500,offset:0});
    expect(drawer.rows[3][6]).toBe('Closed · breakdown unavailable');
    expect(drawer.rows[3].slice(8,13)).toEqual([null,null,null,null,null]);
    expect(drawer.rows.filter(r=>r[6]==='closed'||r[6]==='Closed · breakdown unavailable').map(r=>r.slice(4,6))).toEqual(saved.rows.map(r=>r.slice(0,2)));
    await liveReport(id,s.owner,'closing',[...ids,blank]);
    expect(await snapshot()).toEqual(before);
    if(env.R2_SALES)(await import('node:fs')).appendFileSync(env.R2_SALES+'.frozen',JSON.stringify({edition:env.MYSHOP_EDITION,before,after:await snapshot()})+'\n');
  },60000);

  it('R5 signed-in split dashboard and warehouse-level demand',async()=>{
    if(!env.R5_TOUR)return;
    const {id,s,t,a,milk,tea,cash,card}=await fixture(0);
    const [{branch_id:branch}]=await S.db.query('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',[id,t]);
    for(const pay of [[cash(300),card(200)],[card(200),cash(300)]]){
      await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:a.id,terminalId:t,branchId:branch,pay});
    }
    await S.db.query("UPDATE shop_products SET reorder_point=10 WHERE tenant_id=$1",[id]);
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const day=(await S.db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') as d"))[0].d;
    const read=()=>reportSnapshot('inventory','low-stock',{tenantId:id,branchId:branch,reportWarehouse:s.warehouseId,dateFrom:day,dateTo:day,limit:500,offset:0});
    const low=await read();
    expect(low.rows).toHaveLength(1);
    expect(low.rows[0].slice(3,5)).toEqual([8,1040]);
    expect(low.rows[0].slice(6,10)).toEqual([10,2,260,2]);
    await r5Tour(s,t,'split',{},async()=>{
      await S.db.query('UPDATE shop_products SET reorder_point=12 WHERE tenant_id=$1 AND id=$2',[id,tea]);
    });
    await S.db.query('UPDATE shop_products SET reorder_point=12 WHERE tenant_id=$1 AND id=$2',[id,tea]);
    expect((await read()).rows.find(r=>r[1]==='Tea')?.slice(6,10)).toEqual([12,4,520,2]);
    expect((await S.shifts.getShiftStats(id,a.id)).expectedCash).toBe(460);
  },60000);
  it('R4-02 retained allocation across both entry orders',async()=>{
    const {id,sale,cash,card,stats,s}=await fixture(0);
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const rows=async()=> (await reportSnapshot('sales','payment-method-summary',{tenantId:id,dateFrom:'2026-01-01',dateTo:'2027-12-31',limit:500,offset:0})).rows;
    for(const n of [1,2]){
      await sale(n===1?[cash(300),card(200)]:[card(200),cash(300)]);
      const out=await rows();
      const stored=await S.db.query('SELECT payment_method, payment_details, grand_total FROM shop_sales WHERE tenant_id=$1 ORDER BY created_at',[id]);
      const balances=[await accountNet(S.db,id,'11101'),await accountNet(S.db,id,'11102'),(await stats()).expectedCash];
      if(env.R2_SALES)(await import('node:fs')).appendFileSync(env.R2_SALES+'.mix',JSON.stringify({edition:env.MYSHOP_EDITION,headers:stored.map(x=>x.payment_method),allocations:stored.map(x=>x.payment_details.map((p:any)=>[p.method,p.amount])),cashGL_cardGL_drawer:balances,out})+'\n');
      expect(balances).toEqual([230*n,200*n,230*n]);
      for(const [method,value] of [['Cash',230],['Card',200],['All receipts',430]] as const)
        expect.soft(out.find(row=>row[0]===method)?.slice(0,3)).toEqual([method,n,n*value]);
    }
    await liveReport(id,s.owner,'mix');
  },60000);

  it.each(['card','cash'])('D01-04/05 %s first, compare actual allocation',async(first)=>{
    const {id,stats,sale,cash,card,linked,s}=await fixture(0);
    const bankBalance=async()=>Number((await S.db.query('SELECT balance FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2',[id,s.bankId]))[0].balance);
    const initialBank=await bankBalance();
    const pay=[card(200),cash(300)];
    const ref=await sale(first==='cash'?pay.reverse():pay);
    const posted=await accountNet(S.db,id,'11101');
    const bank=await accountNet(S.db,id,'11102');
    const [row]=await S.db.query('SELECT payment_details,total_paid,change_due,grand_total FROM shop_sales WHERE id=$1 AND tenant_id=$2',[ref,id]);
    const view=(details:any[])=>details.map(p=>({method:p.method,amount:p.amount,gross:p.grossTender??p.amount}));
    const audit={edition:env.MYSHOP_EDITION,first,input:view(pay),cardCapture:'manual entry, no provider',saved:view(row.payment_details),
      paid:+row.total_paid,change:+row.change_due,sale:+row.grand_total,gl:[posted,bank],
      linked:[await linked()-50000,await bankBalance()-initialBank],drawer:(await stats()).expectedCash};
    if(env.SPLIT_TRACE) (await import('node:fs')).appendFileSync(env.SPLIT_TRACE,JSON.stringify(audit)+'\n');
    // Original independent release gate follows the prospective allocation checks.
    expect([posted,bank]).toEqual([230,200]);
    expect(audit.linked).toEqual([230,200]);
    expect(await stats()).toMatchObject({cashCollected:230,cardCollected:200,totalSales:430,totalTransactions:1});
    expect([audit.sale,audit.paid,audit.change]).toEqual([430,500,70]);
    expect(audit.saved).toEqual(audit.input.map(p=>p.method==='Cash'?{...p,amount:230}:p));
    const mirror=await replayTenders(S.db,id,row,ref);
    expect(mirror.details.map(p=>p.amount)).toEqual(audit.saved.map(p=>-p.amount));
    if(env.MYSHOP_EDITION==='network'){
      const before=await S.shop.getSaleById(id,ref);
      const preview=await S.engine.previewCorrection(id,user(s,'owner'),{entity:'sale',id:ref,action:'reverse'});
      expect(preview.blocking.map(b=>b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
      expect(await S.shop.getSaleById(id,ref)).toEqual(before);
      expect([await linked(),await bankBalance(),(await stats()).expectedCash]).toEqual([50230,initialBank+200,230]);
    }
    if(env.DRAWER_POLICY_GATE==='1') expect.soft([posted,bank]).toEqual([230,200]);
    expect((await stats()).expectedCash).toBe(posted);
    expect(await linked()).toBe(50000+posted);
    if(env.MYSHOP_EDITION==='network'){
      const preview=await S.engine.previewCorrection(id,user(s,'owner'),{entity:'sale',id:ref,action:'reverse'});
      expect(preview.blocking.map(b=>b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
      expect(await accountNet(S.db,id,'11101')).toBe(await linked()-50000);
      return;
    }
    await correct(S.engine,s,'owner','sale',ref,'reverse');
    expect((await stats()).expectedCash).toBe(0);
    expect(await linked()).toBe(50000);
    expect([await accountNet(S.db,id,'11101'),await accountNet(S.db,id,'11102'),await bankBalance()-initialBank]).toEqual([0,0,0]);
    const again=await S.engine.previewCorrection(id,user(s,'owner'),{entity:'sale',id:ref,action:'reverse'});
    expect(again.blocking.length).toBeGreaterThan(0);
  });

  it.each(['card','cash'])('SPLIT-01 checkout %s first, lost reply, isolated close',async(first)=>{
    const {s,id,t,a,milk,tea,stats,linked}=await fixture(0);
    const chart=async(bank:string)=>(await S.db.query('SELECT chart_account_id FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$2',[id,bank]))[0].chart_account_id;
    const pay=[{method:'Online',amount:200,chartAccountId:await chart(s.bankId)},
               {method:'Cash',amount:300,chartAccountId:await chart(s.cashId)}];
    const payload=buildSalePayload({
      cart:[{productId:milk,name:'Milk',unitPrice:180},{productId:tea,name:'Tea',unitPrice:250}]
        .map(item=>({...item,quantity:1,taxAmount:0,discountAmount:0})) as any,
      customer:null,totals:{subtotal:430,taxTotal:0,discountTotal:0,grandTotal:430},
      payments:first==='cash'?pay.reverse():pay,totalPaid:500,changeDue:70,
      saleNumber:'SALE-OFF-'+crypto.randomUUID(),branchId:null,terminalId:t,userId:s.cashier,shiftId:a.id,
      createdAt:new Date().toISOString()});
    const send=()=>S.shop.createSale(id,{...structuredClone(payload),userRole:'pos_cashier'} as any);
    const result=await send();
    expect(await send()).toMatchObject({id:result.id,duplicate:true});
    const [one]=await S.db.query('SELECT count(*) n,sum(grand_total) total FROM shop_sales WHERE tenant_id=$1',[id]);
    expect([+one.n,+one.total]).toEqual([1,430]);
    expect([(await stats()).expectedCash,await linked()-50000,await accountNet(S.db,id,'11101'),await accountNet(S.db,id,'11102')]).toEqual([230,230,230,200]);
    await S.shifts.closeShift(id,a.id,{closingCashActual:230});
    expect(await stats()).toMatchObject({expectedCash:230,cashCollected:230,bankTransfer:200,totalSales:430,totalTransactions:1});
    const [snapshot]=await S.db.query('SELECT z_snapshot FROM cashier_shifts WHERE id=$1 AND tenant_id=$2',[a.id,id]);
    expect(snapshot.z_snapshot).toBeTruthy();
    expect(await send()).toMatchObject({id:result.id,duplicate:true});
    const [repeat]=await S.db.query('SELECT z_snapshot FROM cashier_shifts WHERE id=$1 AND tenant_id=$2',[a.id,id]);
    expect(repeat.z_snapshot).toEqual(snapshot.z_snapshot);
    expect(await accountNet(S.db,id,'81006')).toBe(0);
  });

  it('SPLIT-01 exact payment, partial cash refund and historical allocation',async()=>{
    const {s,id,milk,sale,cash,card,stats,linked}=await fixture(0);
    const ref=await sale([cash(230),card(200)]);
    await returnLines(S.returns,S.db,s,ref,'CASH',[[milk,1]],'PARTIAL');
    expect([(await stats()).expectedCash,await linked()-50000,await accountNet(S.db,id,'11102')]).toEqual([50,50,200]);
    const historical=await replayTenders(S.db,id,{grand_total:430,payment_details:[cash(300),card(200)]},'legacy');
    expect(historical.details.map(p=>p.amount)).toEqual([-300,-130]);
  });

  it('SPLIT-01 rejects invalid, insufficient, mismatched and wrongly linked tenders before posting',async()=>{
    const {id,sale,cash,card,stats,linked,s}=await fixture(0);
    await expect(sale([cash(50),card(431)])).rejects.toThrow(/exceed/);
    await expect(sale([cash(200),card(200)])).rejects.toThrow(/covering/);
    const captured={...card(200),capturedAmount:201};
    await expect(sale([cash(300),captured])).rejects.toThrow(/reconcile/);
    const wrong={...card(200),bankAccountId:s.cashId};
    await expect(sale([cash(300),wrong])).rejects.toThrow(/linked/);
    expect([(await stats()).expectedCash,await linked()-50000,await accountNet(S.db,id,'11102')]).toEqual([0,0,0]);
    expect(await S.db.query('SELECT id FROM shop_sales WHERE tenant_id=$1',[id])).toHaveLength(0);
  });

  it('SPLIT-01 multiple noncash amounts stay individual in every position',async()=>{
    const {id,sale,cash,card,stats}=await fixture(0);
    const online={...card(120),method:'Online',confirmedAmount:120};
    for(const pay of [[cash(300),card(80),online],[online,cash(300),card(80)],[card(80),online,cash(300)]]){
      const ref=await sale(pay);
      const [row]=await S.db.query('SELECT payment_details FROM shop_sales WHERE id=$1',[ref]);
      expect(row.payment_details.map((p:any)=>p.amount)).toEqual(pay.map(p=>p.method==='Cash'?230:p.amount));
    }
    expect([(await stats()).expectedCash,await accountNet(S.db,id,'11102')]).toEqual([690,600]);
  });

  it('SPLIT-01 change fully returned, no second deduction',async()=>{
    const {id,sale,cash,card,stats,linked}=await fixture(0);
    await sale([cash(300),card(430)]);
    await sale([card(430),cash(300)]);
    expect([(await stats()).expectedCash,await linked(),await accountNet(S.db,id,'11102')]).toEqual([0,50000,860]);
  });

  it('SPLIT-01 shared Cloud sale path',async()=>{
    const {id,sale,cash,card}=await fixture(0);
    const prior=[env.MYSHOP_EDITION,env.MYSHOP_MODE];
    try{
      env.MYSHOP_EDITION=env.MYSHOP_MODE='cloud';
      await sale([cash(300),card(200)]);
      await sale([card(200),cash(300)]);
      expect([await accountNet(S.db,id,'11101'),await accountNet(S.db,id,'11102')]).toEqual([460,400]);
    } finally {[env.MYSHOP_EDITION,env.MYSHOP_MODE]=prior;}
  });

  it('Round 2 D01-09 reprint the persisted sale with no financial side effects',async()=>{
    const {id,sale,cash,card,stats,linked}=await fixture(0);
    for(const pay of [[cash(300),card(200)],[card(200),cash(300)]]){
      const ref=await sale(pay);
      const get=()=>S.shop.getSaleById(id,ref);
      const before=await get();
      const snapshot=async()=>[await linked(),await accountNet(S.db,id,'11102'),(await stats()).expectedCash,
        (await S.db.query('SELECT count(*) n FROM journal_entries WHERE tenant_id=$1',[id]))[0].n];
      const balances=await snapshot();
      for(let n=1;n<=2;n++){
        await S.shop.incrementReprintCount(id,ref);
        const row=await get();
        expect(row.reprintCount).toBe(n);
        expect(row.paymentDetails).toEqual(before.paymentDetails);
        expect(await snapshot()).toEqual(balances);
      }
      if(env.R2_SALES) (await import('node:fs')).appendFileSync(env.R2_SALES,JSON.stringify({
        edition:env.MYSHOP_EDITION, id:ref,saleNumber:before.saleNumber,grandTotal:before.grandTotal,
        totalPaid:before.totalPaid,changeDue:before.changeDue,paymentMethod:before.paymentMethod,
        paymentDetails:before.paymentDetails.map(({method,amount,grossTender}:any)=>({method,amount,grossTender})),
        createdAt:before.createdAt,items:before.items,status:'Completed'
      })+'\n');
    }
  });
  it('Round 2 D01-14 rollback on interrupted close and one committed retry',async()=>{
    const {id,a,linked}=await fixture(0);
    // Inject a fault after the real closing UPDATE, before COMMIT in this synthetic database only.
    await S.db.query(`CREATE FUNCTION r2_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'injected close fault'; END; $$`);
    await S.db.query(`CREATE TRIGGER r2_abort AFTER UPDATE OF z_snapshot ON cashier_shifts FOR EACH ROW EXECUTE FUNCTION r2_abort()`);
    const close=()=>S.shifts.closeShift(id,a.id,{closingCashActual:50,varianceReason:'synthetic'});
    try{await expect(close()).rejects.toThrow(/injected close fault/)}
    finally{await S.db.query('DROP TRIGGER r2_abort ON cashier_shifts');await S.db.query('DROP FUNCTION r2_abort()')}
    const row=async()=>(await S.db.query('SELECT status,z_snapshot::text z,closing_time FROM cashier_shifts WHERE tenant_id=$1 AND id=$2',[id,a.id]))[0];
    expect(await row()).toMatchObject({status:'open',z:null,closing_time:null});
    expect(await linked()).toBe(50000);
    expect(await accountNet(S.db,id,'11101')).toBe(0);
    const {spawn}=await import('node:child_process');
    const child=spawn(process.execPath,['--import','tsx','hybrid-tests/interrupt-close.mjs'],{
      windowsHide:true,stdio:'ignore',env:{...env,R4_TENANT:id,R4_SHIFT:a.id}});
    const exit=await new Promise<number|null>((done,fail)=>{
      const timer=setTimeout(()=>child.kill(),20000);
      child.once('exit',code=>{clearTimeout(timer);done(code)});
      child.once('error',fail);
    });
    expect(exit).toBe(84);
    expect(await row()).toMatchObject({status:'open',z:null,closing_time:null});
    expect(await linked()).toBe(50000);
    expect(await accountNet(S.db,id,'11101')).toBe(0);
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R4 D01-14 exit 84 after UPDATE, open, no snapshot, GL zero, linked 50000\n');
    await close();
    const after=await row();
    expect(after.z).toBeTruthy();
    expect(after.closing_time).toBeTruthy();
    await expect(close()).rejects.toThrow(/already closed/);
    expect(await row()).toEqual(after);
    expect(await accountNet(S.db,id,'11101')).toBe(50);
  });
  it('Round 2 rejects missing, inactive, ambiguous, wrong-role and cross-tenant split links',async()=>{
    const {id,s,sale,cash,card,stats,linked}=await fixture(0);
    const other=await createShop(S.db,'other');
    for(const bankAccountId of [other.bankId,crypto.randomUUID(),s.cashId]){
      await expect(sale([cash(300),{...card(200),bankAccountId}])).rejects.toThrow(/linked/);
    }
    await S.db.query('UPDATE shop_bank_accounts SET is_active=false WHERE id=$1',[s.bankId]);
    await expect(sale([cash(300),card(200)])).rejects.toThrow(/linked/);
    await S.db.query('UPDATE shop_bank_accounts SET is_active=true WHERE id=$1',[s.bankId]);
    const [chart]=await S.db.query("INSERT INTO shop_bank_accounts(tenant_id,name,account_type,is_active,balance,chart_account_id) SELECT tenant_id,'Duplicate','Cash',true,0,chart_account_id FROM shop_bank_accounts WHERE id=$1 RETURNING chart_account_id",[s.cashId]);
    const ambiguous={...cash(300),bankAccountId:undefined,chartAccountId:chart.chart_account_id};
    await expect(sale([ambiguous as any,card(200)])).rejects.toThrow(/linked/);
    expect([await linked(),(await stats()).expectedCash,await accountNet(S.db,id,'11102')]).toEqual([50000,0,0]);
  });
  it('Round 2 refuses a receipt override on an ordinary tender',async()=>{
    const {sale,cash}=await fixture(0);
    const fake={...cash(500),grossTender:900};
    await expect(sale([fake])).rejects.toThrow(/tender/i);
  });
  it.each([50,-50])('D01-13/14/retry genuine variance %i',async(diff)=>{
    const {id,a}=await fixture();
    const payload={closingCashActual:1650+diff};
    await expect(S.shifts.closeShift(id,a.id,payload)).rejects.toThrow(/reason/i);
    const count=()=>S.shifts.closeShift(id,a.id,{...payload,varianceReason:'synthetic'});
    const results=await Promise.allSettled([count(),count()]);
    expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    expect(await accountNet(S.db,id,'11101')).toBe(diff);
  });
  it('D01-06/07 card excluded and partial and full cash refunds',async()=>{
    const {s,id,stats,sale,card,cash,milk,tea}=await fixture(0);
    await sale([card(430)]);
    expect((await stats()).expectedCash).toBe(0);
    const one=await sale([cash(500)]);
    await returnLines(S.returns,S.db,s,one,'CASH',[[milk,1]],'PARTIAL');
    expect((await stats()).expectedCash).toBe(250);
    const two=await sale([cash(500)]);
    await returnLines(S.returns,S.db,s,two,'CASH',[[milk,1],[tea,1]],'FULL');
    expect((await stats()).expectedCash).toBe(250);
  });
  async function handovers(){
    const f=await fixture(0),{s,id,a}=f;
    const {postRiderReceipt}=await import('../hybrid/fulfillment.js');
    const pos=S.db.getPool()!;
    const p={tenant:id,branch:'local',pos,cashCode:'11180',differenceCode:'11181',epoch:()=>''};
    for(const code of ['11180','11181'])await S.accounting.getOrCreateAccountByCode(id,code,code,'Asset');
    const order=crypto.randomUUID();
    const rows=await S.accounting.getBankBalances(id,p);
    for(const code of ['11180','11181']){
      expect(rows.find((row:any)=>row.code===code)).toMatchObject({available:false});
    }
    expect(rows.find((row:any)=>row.code==='11101')).toMatchObject({balance:0,available:true});
    const pay=async(amount:number,receipt:string=crypto.randomUUID(),shift=a.id,actor=s.cashier)=>{
      const c=await pos.connect();
      try{
        await c.query('BEGIN');
        await postRiderReceipt(c,p,[id,p.branch,order],receipt,shift,actor,amount*100,'invoiced',Date.now());
        await c.query('COMMIT');
      }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
    };
    const evidence=async()=>[
      await f.linked(),await accountNet(S.db,id,'11101'),
      Number((await S.db.query('SELECT count(*) n FROM hybrid.receipts WHERE tenant_id=$1',[id]))[0].n)
    ];
    return {...f,pay,evidence,order};
  }
  it.each([false,true])('D01-10..12/15 D02-01..03/06/12 fresh and historic gap=%s',async(historic)=>{
    const {id,a,t,s,milk,tea,cash,stats,pay,evidence}=await handovers();
    await S.db.query('UPDATE shop_bank_accounts SET balance=0 WHERE tenant_id=$1 AND id=$2',[id,s.cashId]);
    await pay(200);
    expect(await evidence()).toEqual([200,200,1]);
    for(const n of [410,500,540])await pay(n);
    expect((await stats()).expectedCash).toBe(1650);
    await S.shifts.closeShift(id,a.id,{closingCashActual:1650});
    const snapshot=async()=>(await S.db.query('SELECT z_snapshot::text z FROM cashier_shifts WHERE id=$1',[a.id]))[0].z;
    const saved=await snapshot();
    const b=await S.shifts.startShift(id,s.cashier,t,1650);
    const receipt=crypto.randomUUID();
    await pay(600,receipt,b.id);
    await pay(400,crypto.randomUUID(),b.id);
    await sellLines(S.shop,s,[[milk,1,180],[tea,1,250]],{shiftId:b.id,terminalId:t,pay:[cash(500)]});
    expect(await evidence()).toEqual([3080,3080,6]);
    if(historic)await S.db.query('UPDATE shop_bank_accounts SET balance=430 WHERE tenant_id=$1 AND id=$2',[id,s.cashId]);
    const expected=[historic?430:3080,3080,6];
    await expect(pay(600,receipt,b.id)).rejects.toThrow(/duplicate/i);
    for(let i=0;i<2;i++){
      expect((await S.shifts.getShiftStats(id,b.id)).expectedCash).toBe(3080);
      expect(await evidence()).toEqual(expected);
    }
    await S.shifts.closeShift(id,b.id,{closingCashActual:3080});
    if(!historic && env.R2_SALES){
      const [closed]=await S.db.query('SELECT opening_time,closing_time,z_snapshot FROM cashier_shifts WHERE tenant_id=$1 AND id=$2',[id,b.id]);
      expect(new Date(closed.closing_time).getTime()).toBeGreaterThanOrEqual(new Date(closed.opening_time).getTime());
      expect(+closed.z_snapshot.closing.actual).toBe(3080);
      (await import('node:fs')).writeFileSync(env.R2_SALES+'.'+env.MYSHOP_EDITION+'.close',JSON.stringify({
        openedAt:closed.opening_time,closedAt:closed.closing_time,actual:closed.z_snapshot.closing.actual
      }));
    }
    expect(await evidence()).toEqual(expected);
    expect(await snapshot()).toBe(saved);
    const day=(await import('../services/dayService.js')).getDayService();
    expect((await day.suggestion(S.db,id))?.amount).toBe(3080);
    expect(await accountNet(S.db,id,'81006')).toBe(0);
  });
  it.each(['missing','ambiguous'])('D02-05/09 %s mapping rolls back receipt and journal',async(kind)=>{
    const {id,s,pay,evidence}=await handovers();
    if(kind==='missing')await S.db.query('UPDATE shop_bank_accounts SET is_active=false WHERE id=$1',[s.cashId]);
    else await S.db.query("INSERT INTO shop_bank_accounts(tenant_id,name,account_type,is_active,balance,chart_account_id) SELECT tenant_id,'Other','Cash',true,0,chart_account_id FROM shop_bank_accounts WHERE id=$1",[s.cashId]);
    await expect(pay(200)).rejects.toThrow(/linked cash/);
    expect(await evidence()).toEqual([50000,0,0]);
  });
  it('D01-06 Khata excludes the full credit invoice from drawer cash',async()=>{
    const {s,a,t,stats,milk,linked}=await fixture(0);
    const before=await linked();
    await sellLines(S.shop,s,[[milk,1,180]],{shiftId:a.id,terminalId:t,customerId:s.customerId,pay:[{method:'Khata / Credit',amount:180}]});
    expect((await stats()).expectedCash).toBe(0);
    expect(await linked()).toBe(before);
  });
  it('Round 2 next-date receipt has no new sale and after-close moves leave snapshot untouched',async()=>{
    const {id,a,s,pay,stats,evidence}=await handovers();
    const day=(await import('../services/dayService.js')).getDayService(),actor={id:s.owner,role:'admin'};
    // Supply an opening rider balance from a prior synthetic date, separate from today's receipts.
    const [prior]=await S.db.query("INSERT INTO journal_entries(tenant_id,date,reference,status) VALUES($1,current_date-1,'Prior synthetic custody','Posted') RETURNING id",[id]);
    await S.accounting.getOrCreateAccountByCode(id,'41001','Sales','Income');
    await S.db.query("INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit) SELECT $1,$2,id,CASE code WHEN '11180' THEN 600 ELSE 0 END,CASE code WHEN '41001' THEN 600 ELSE 0 END FROM accounts WHERE tenant_id=$1 AND code IN ('11180','41001')",[id,prior.id]);
    await pay(600);
    expect(await stats()).toMatchObject({totalSales:0,cashCollected:0,riderCashReceived:600,expectedCash:600});
    expect(await accountNet(S.db,id,'11180')).toBe(0);
    expect(await S.db.query('SELECT id FROM shop_sales WHERE tenant_id=$1',[id])).toHaveLength(0);
    await S.shifts.closeShift(id,a.id,{closingCashActual:600});
    const snapshot=async()=>(await S.db.query('SELECT z_snapshot::text z FROM cashier_shifts WHERE id=$1',[a.id]))[0].z;
    const closed=await snapshot();
    const move={kind:'deposit',bankAccountId:s.bankId,amount:100,note:'Synthetic bank deposit'};
    await expect(day.transfer(id,{id:s.cashier,role:'pos_cashier'},move)).rejects.toThrow(/owner/i);
    await day.transfer(id,actor,move);
    expect((await day.suggestion(S.db,id))?.amount).toBe(500);
    expect(await evidence()).toEqual([50500,500,1]);
    expect(await snapshot()).toBe(closed);
  });
  it('D02-11 expense and supplier disbursement move both balances by the debit',async()=>{
    const {bill,id,s,pay,evidence}=await handovers();
    await pay(600);
    await mapSyntheticExpenses(S,id);
    const acc=(await S.db.query("SELECT id FROM accounts WHERE tenant_id=$1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1",[id]))[0].id;
    const today=new Date().toISOString().slice(0,10);
    await S.expenses.createExpense(id,{expenseDate:today,accountId:acc,amount:50,paymentAccountId:s.cashId,description:'Synthetic expense'});
    expect(await evidence()).toEqual([50550,550,1]);
    await S.procurement.recordSupplierPayment(id,{supplierId:s.vendorId,amount:100,paymentMethod:'Cash',bankAccountId:s.cashId,paymentDate:today,allocations:[{purchaseBillId:bill,amount:100}]});
    expect(await evidence()).toEqual([50450,450,1]);
  });
  it('R3 Safe, drawer, reserved and stale payment links stay separate',async()=>{
    const {bill,id,s,pay,evidence,a}=await handovers();
    await pay(600);
    await mapSyntheticExpenses(S,id);
    const acc=(await S.db.query("SELECT id FROM accounts WHERE tenant_id=$1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1",[id]))[0].id;
    const today=new Date().toISOString().slice(0,10);
    const context={role:'admin',userId:s.owner,request:{safe:true,note:'Synthetic safe payment'}};
    const expense=(bank:string)=>S.expenses.createExpense(id,{expenseDate:today,accountId:acc,amount:50,paymentAccountId:bank,description:'Synthetic expense',createdBy:s.owner,counterCash:context});
    const payment=(bank:string)=>S.procurement.recordSupplierPayment(id,{supplierId:s.vendorId,amount:100,paymentMethod:'Cash',bankAccountId:bank,paymentDate:today,allocations:[{purchaseBillId:bill,amount:100}]},{counterCash:context});
    const before=await evidence();
    for(const bank of [s.bankId,crypto.randomUUID()]){
      await expect(expense(bank)).rejects.toThrow();
      await expect(payment(bank)).rejects.toThrow();
    }
    expect(await evidence()).toEqual(before);
    if(env.MYSHOP_EDITION==='simple'){
      await S.shifts.closeShift(id,a.id,{closingCashActual:600});
      const day=(await import('../services/dayService.js')).getDayService();
      await day.transfer(id,{id:s.owner,role:'admin'},{amount:200,kind:'to_safe',note:'Synthetic source'});
      const drawer=await evidence();
      await expense(s.cashId);
      await payment(s.cashId);
      expect(await accountNet(S.db,id,'11106')).toBe(50);
      expect(await evidence()).toEqual(drawer);
    }else {
      await expect(expense(s.cashId)).rejects.toThrow();
      await expect(payment(s.cashId)).rejects.toThrow();
      expect(await evidence()).toEqual(before);
    }
  });
  it('D02-11 transfer out and back preserves opening offset',async()=>{
    const {id,s,pay,evidence,a}=await handovers();
    await pay(600);
    await S.shifts.closeShift(id,a.id,{closingCashActual:600});
    const day=(await import('../services/dayService.js')).getDayService();
    const actor={id:s.owner,role:'admin'};
    await day.transfer(id,actor,{amount:200,kind:'to_safe',note:'Synthetic safe deposit'});
    expect(await evidence()).toEqual([50400,400,1]);
    await day.transfer(id,actor,{amount:200,kind:'from_safe',note:'Synthetic withdrawal'});
    expect(await evidence()).toEqual([50600,600,1]);
  });
  it('R8 D02-12 restored drawer reads, replay and zero variance do not repair synthetic short linkage',async()=>{
    const {id,a,s,pay,evidence,stats,t}=await handovers()
    const key=crypto.randomUUID()
    await pay(3080,key)
    await S.db.query('UPDATE shop_bank_accounts SET balance=430 WHERE tenant_id=$1 AND id=$2',[id,s.cashId])
    for(let i=0;i<2;i++){
      expect((await S.shifts.getCurrentShift(id,s.cashier,t))?.id).toBe(a.id)
      expect((await stats()).expectedCash).toBe(3080)
      expect(await evidence()).toEqual([430,3080,1])
    }
    await expect(pay(3080,key)).rejects.toThrow(/duplicate/i)
    await S.shifts.closeShift(id,a.id,{closingCashActual:3080})
    expect((await stats()).expectedCash).toBe(3080)
    expect(await evidence()).toEqual([430,3080,1])
    const [r]=await S.db.query('SELECT * FROM cashier_shifts WHERE tenant_id=$1 AND id=$2',[id,a.id])
    expect(Number(r.variance_amount)).toBe(0)
    const {validClosing}=await import('../shared/validClosing.js')
    expect(validClosing(r.z_snapshot,r)).toBe(true)
    expect(r.z_snapshot.source).toBe('close')
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R8 D02 '+env.MYSHOP_EDITION+' restored drawer reads twice, replay refused, linked 430 GL 3080 receipt 1, closed variance zero. Native snapshot passed.\n')
  })
  it('D02-12 new receipt preserves a prior synthetic deficit',async()=>{
    const {id,s,pay,evidence}=await handovers();
    await pay(3080);
    await S.db.query('UPDATE shop_bank_accounts SET balance=430 WHERE tenant_id=$1 AND id=$2',[id,s.cashId]);
    await pay(100);
    expect(await evidence()).toEqual([530,3180,2]);
  });
  it('R4 D02-06/08 two independent receiving processes, no reply after commit and denied retransmission',async()=>{
    const {s,id,a,order,pay,evidence,stats}=await handovers();
    const b=await S.shifts.startShift(id,s.cashier2,await terminal(S.db,s),0);
    const key=crypto.randomUUID();
    const {spawn}=await import('node:child_process');
    let ready=0;
    const kids=([ [a.id,s.cashier,600,key], [b.id,s.cashier2,400,crypto.randomUUID()] ] as const).map(([shift,actor,cash,receipt])=>
      spawn(process.execPath,['--import','tsx','hybrid-tests/r4-counter.mjs'],{
        windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],env:{...env,R4_TENANT:id,R4_SHIFT:shift,R4_ACTOR:actor,R4_ORDER:order,R4_KEY:receipt,R4_CASH:String(cash)}}));
    const codes=await Promise.all(kids.map(child=>new Promise((done,fail)=>{
      const timer=setTimeout(()=>child.kill(),18000);
      child.once('exit',code=>{clearTimeout(timer);done(code)});
      child.once('message',value=>{if(value==='ready'&&++ready===2)for(const k of kids)k.send('go')});
      child.once('error',fail);
    })));
    expect(codes).toEqual([87,87]);
    await expect(pay(600,key)).rejects.toThrow(/duplicate/i);
    await expect(pay(-600,crypto.randomUUID())).rejects.toThrow(/check constraint/i);
    expect(await evidence()).toEqual([51000,1000,2]);
    expect((await stats()).expectedCash).toBe(600);
    expect((await S.shifts.getShiftStats(id,b.id)).expectedCash).toBe(400);
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R4 D02-06/08 two processes exit 87, replay denied, drawer 600/400 GL 1000 linked 51000 receipts 2\n');
  });
  it('D02-04/08 concurrent receipts retain opening offset and receiving counter',async()=>{
    const {s,id,pay,evidence,stats}=await handovers();
    const b=await S.shifts.startShift(id,s.cashier2,await terminal(S.db,s),0);
    const key=crypto.randomUUID();
    const results=await Promise.allSettled([pay(600,key),pay(600,key),pay(400,crypto.randomUUID(),b.id,s.cashier2)]);
    expect(results.filter(v=>v.status==='fulfilled')).toHaveLength(2);
    expect(await evidence()).toEqual([51000,1000,2]);
    expect((await stats()).expectedCash).toBe(600);
    expect((await S.shifts.getShiftStats(id,b.id)).expectedCash).toBe(400);
  });
  it('D02-13 reference ledger and Trial Balance boundaries (synthetic journal input)',async()=>{
    const shop=await createShop(S.db,'reference'),id=shop.tenantId;
    const q=(sql:string,...args:any[])=>S.db.query(sql,[id,...args]);
    await q("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
    for(const [code,type] of [['11301','Asset'],['21101','Liability'],['11180','Asset'],['11181','Asset'],['41001','Income'],['51001','Expense']])
      await S.accounting.getOrCreateAccountByCode(id,code,code,type as any);
    let n=0;
    async function book(lines:Record<string,number>,at='2026-12-19 08:00:00'){
      expect(Object.values(lines).reduce((a,b)=>a+b,0)).toBe(0);
      const [j]=await q("INSERT INTO journal_entries(tenant_id,date,reference,status) VALUES($1,$2,$3,'Posted') RETURNING id",at,'Fixture-'+(++n));
      for(const [code,v] of Object.entries(lines))await q('INSERT INTO ledger_entries(tenant_id,journal_entry_id,account_id,debit,credit) SELECT $1,$2,id,$4,$5 FROM accounts WHERE tenant_id=$1 AND code=$3',j.id,code,Math.max(0,v),Math.max(0,-v));
    }
    const {runReportDataQuery}=await import('../services/reporting/reportQueryRunner.js');
    const report=(key:string,day:string)=>{
      const [category,slug]=key.split('/');
      return runReportDataQuery(category,slug,{tenantId:id,dateFrom:day,dateTo:day,limit:100,offset:0});
    };
    const tb=async(day:string)=>(await report('financial/trial-balance','2026-12-'+day)).rows.at(-1)?.slice(3);
    const {storageWallClock}=await import('../utils/storageTime.js');
    await book({'11301':2065,'21101':-2065},storageWallClock(new Date('2026-12-18T19:00:00Z')));
    for(const [sale,cost,paid,first] of [[610,250,610,200],[1040,440,1040,500],[1040,440,1000,600]]){
      await book({'11180':paid,...(sale===paid?{}:{'11181':sale-paid}),'41001':-sale,'51001':cost,'11301':-cost});
      for(const x of [first,paid-first])await book({'11101':x,'11180':-x});
      if(first===500){
        expect(await tb('18')).toEqual([0,0,0,0,0,0]);
        expect(await tb('19')).toEqual([6055,6055,0,0,3715,3715]);
        const mtd=await runReportDataQuery('financial','trial-balance',{tenantId:id,dateFrom:'2026-12-01',dateTo:'2026-12-19',limit:100,offset:0});
        expect(mtd.rows.at(-1)?.slice(3)).toEqual([6055,6055,0,0,3715,3715]);
        if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.early',JSON.stringify({edition:env.MYSHOP_EDITION,day18:await tb('18'),day19:await tb('19'),mtd:mtd.rows})+'\n');
      }
    }
    await book({'11101':430,'41001':-430,'51001':190,'11301':-190});
    expect(await tb('19')).toEqual([9155,9155,0,0,5185,5185]);
    for(const day of ['19','20']){
      const amount=(slug:string)=>report('financial/'+slug,'2026-12-'+day);
      const bs=await amount('balance-sheet'),pl=await amount('profit-loss'),cash=await amount('cash-flow');
      expect(bs.rows.map(r=>r[1])).toEqual([3865,2065,0,1800,3865]);
      expect(pl.rows.map(r=>r[1])).toEqual(day==='19'?[3120,1320,1800,0,1800]:[]);
      expect(cash.rows[0].slice(2)).toEqual(day==='19'?[0,3080,0,3080]:[3080,0,0,3080]);
      console.log('R3-GL',day,JSON.stringify({balance:bs.rows,income:pl.rows,cash:cash.rows}));
    }
    expect(await tb('20')).toEqual([0,0,5185,5185,5185,5185]);
    for(const [code,value,count] of [['11101',3080,7],['11180',0,9],['11181',40,1],['11301',745,5],['21101',-2065,1],['41001',-3120,4],['51001',1320,4]] as const){
      expect(await accountNet(S.db,id,code)).toBe(value);
      const [acct]=await q('SELECT id FROM accounts WHERE tenant_id=$1 AND code=$2',code);
      const data=await S.accounting.getJournalEntriesPage(id,{limit:1,offset:0,dateFrom:'2026-12-19',dateTo:'2026-12-19',accountId:acct.id});
      expect(data.total).toBe(count);
      expect(data.items[0].selectedLine?.closing).toBe(value);
      expect(data.items[0].date).toBe('2026-12-19');
    }
    const till=await terminal(S.db,shop);
    const branch=(await q('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',till))[0].branch_id;
    await S.db.query('CREATE TABLE hybrid.mapping(tenant text,branch text,local_tenant text,local_branch text)');
    await S.db.query('CREATE TABLE hybrid.orders(tenant text,branch text,id uuid,customer text,request jsonb)');
    await S.db.query('CREATE TABLE hybrid.dispatch(tenant text,branch text,id uuid,ticket jsonb,stage text)');
    await q("INSERT INTO hybrid.mapping VALUES('remote','a',$1,$2)",branch);
    const milk=await shop.product('Garden milk',60),tea=await shop.product('Breakfast tea',130);
    const times=['07:05','10:45','17:05','17:57'];
    for(const amount of [610,1040,1040,430]){
      const [sale]=await q("INSERT INTO shop_sales(tenant_id,sale_number,subtotal,tax_total,grand_total,payment_method,created_at,branch_id,user_id) VALUES($1,$2,$3,0,$3,$4,'2026-12-19 12:00:00',$5,$6) RETURNING id",crypto.randomUUID(),amount,amount===430?'Cash':'Hybrid COD',branch,amount===430?shop.owner:null);
      await q('UPDATE shop_sales SET created_at=$3 WHERE tenant_id=$1 AND id=$2',sale.id,storageWallClock(new Date('2026-12-19T'+times.shift()+':00+05:00')));
      for(const [product,qty,price,cost] of [[milk,amount===610?2:amount===430?1:3,180,60],[tea,amount===1040?2:1,250,130]] as const)
        await q('INSERT INTO shop_sale_items(tenant_id,sale_id,product_id,quantity,unit_price,subtotal,unit_cost_at_sale) VALUES($1,$2,$3,$4,$5,$6,$7)',sale.id,product,qty,price,qty*price,cost);
      if(amount===430)continue
      const order=crypto.randomUUID()
      for(const tenant of ['remote','other']){
        await S.db.query("INSERT INTO hybrid.orders VALUES($1,'a',$2,'buyer',$3)",[tenant,order,JSON.stringify({contact:{name:tenant==='remote'?'Synthetic Customer A':'Wrong tenant'}})])
        await S.db.query("INSERT INTO hybrid.dispatch VALUES($1,'a',$2,$3,'invoiced')",[tenant,order,JSON.stringify({sale:sale.id})])
      }
    }
    for(const key of ['sales/sales-by-customer','sales/sales-by-cashier','customers/customer-purchase-history','customers/top-customers','cash_shift/cashier-performance']){
      const r=await report(key,'2026-12-19');
      expect(r.columns[0],JSON.stringify(r.rows)).not.toBe('Error');
      expect(r.rows.length).toBe(key.endsWith('history')?4:2);
      expect(JSON.stringify(r.rows)).not.toContain('Synthetic Customer A')
      const [category,slug]=key.split('/')
      const full=await runReportDataQuery(category,slug,{tenantId:id,dateFrom:'2026-12-19',dateTo:'2026-12-19',limit:100,offset:0,hybridBuyer:true})
      expect(full.columns[0],JSON.stringify(full.rows)).not.toBe('Error')
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.attribution',JSON.stringify({edition:env.MYSHOP_EDITION,key,restricted:r.rows,authorized:full.rows})+'\n');
      expect(JSON.stringify(full.rows)).not.toContain('Wrong tenant')
      if(key.endsWith('history'))expect(full.rows.filter(row=>row[2]==='Synthetic Customer A')).toHaveLength(3)
      else{
         expect(full.rows[0].slice(-2)).toEqual([2690,'Hybrid'])
         expect(full.rows[1].slice(-2)).toEqual([430,'Counter'])
         expect(full.rows[0][0]).toBe(key.includes('cashier')?'Hybrid · Auto-posted':'Synthetic Customer A')
      }
    }
    expect((await report('sales/sales-by-hour','2026-12-19')).rows).toEqual([[7,1,610],[10,1,1040],[17,2,1470]]);
    const repeat=await runReportDataQuery('customers','repeat-purchase-analysis',{tenantId:id,dateFrom:'2026-12-19',dateTo:'2026-12-19',limit:500,offset:0,hybridBuyer:true});
    expect(repeat.rows[0].slice(0,4)).toEqual(['Synthetic Customer A',3,2690,2]);
    const svc=(await import('../services/reporting/reportingAnalyticsService.js')).getReportingAnalyticsService();
    const dashboard:any=await svc.getExecutiveSummary({tenantId:id,dateFrom:'2026-12-01',dateTo:'2026-12-20',status:'Completed'});
    expect(dashboard.kpis).toMatchObject({orders:4,netSales:3120,lineCost:1320,netProfit:1800,averageOrderValue:780});
    expect(dashboard.kpis.grossMarginPct).toBeCloseTo(57.69,2);
    if(env.R2_SALES){
      const fs=await import('node:fs');
      const {editionCatalog}=await import('../services/reporting/reportCatalog.js');
      const {reportSnapshot,resultToCsv}=await import('../services/reporting/reportQueryRunner.js');
      const output=env.R2_SALES+'.'+env.MYSHOP_EDITION+'.catalog.jsonl';
      const failed:string[]=[];
      for(const {category,slug} of editionCatalog()){
        for(const day of ['18','19','20']){
          const date='2026-12-'+day;
          const record={category,slug,date};
          try{
            const data=await reportSnapshot(category,slug,{tenantId:id,dateFrom:date,dateTo:date,limit:500,offset:0});
            const csv=resultToCsv(data);
            expect(data.rows.every(row=>row.length===data.columns.length)).toBe(true);
            fs.appendFileSync(output,JSON.stringify({...record,total:data.total,columns:data.columns,bytes:Buffer.byteLength(csv)})+'\n');
            if(day==='19'&&['profit-loss','balance-sheet','cash-flow','trial-balance','ledger-reports','journal-reports'].includes(slug))
              fs.writeFileSync(output+'.'+slug+'.csv',csv);
          }catch(error:any){
            failed.push(slug);
            fs.appendFileSync(output,JSON.stringify({...record,error:error.message})+'\n');
          }
        }
      }
      expect([...new Set(failed)]).toEqual([]);
    }
  });
  it('R3 recorded thirteen movements, 745 stock, 1630 retail, 1605 gap, no future position',async()=>{
    const s=await createShop(S.db,'stock19');
    const id=s.tenantId;
    await S.db.query("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1",[id]);
    for(const [name,cost,price,moves] of [
      ['Milk',60,180,[12,-2,-1,1,-3,-3,-1]],
      ['Tea',130,250,[10,-1,-2,-2,-1]],
      ['Last',45,90,[1]]
    ] as const){
      const product=await s.product(name,cost);
      const onHand=moves.reduce((a:number,b)=>a+b,0);
      await S.db.query("UPDATE shop_products SET retail_price=$3,reorder_point=10,updated_at='2026-12-19 09:00' WHERE tenant_id=$1 AND id=$2",[id,product,price]);
      await S.db.query(`INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand)
        VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,product_id,warehouse_id) DO UPDATE SET quantity_on_hand=$4`,[id,s.warehouseId,product,onHand]);
      for(const [i,qty] of moves.entries())await S.db.query(`INSERT INTO shop_inventory_movements(tenant_id,product_id,warehouse_id,type,quantity,unit_cost,created_at)
        VALUES($1,$2,$3,$4,$5,$6,timestamp '2026-12-19 09:00'+$7::int*interval '1 minute')`,
        [id,product,s.warehouseId,!i?'Purchase':qty>0?'Hybrid return':i===moves.length-1?'Sale':'Hybrid pickup',qty,cost,i]);
    }
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const read=async(slug:string,day:string)=> (await reportSnapshot('inventory',slug,{tenantId:id,dateFrom:'2026-12-'+day,dateTo:'2026-12-'+day,limit:500,offset:0})).rows;
    for(const slug of ['stock-ledger','inventory-valuation','low-stock','warehouse-stock','reorder-suggestions','dead-stock','inventory-movement']){
      expect(await read(slug,'18')).toHaveLength(0);
    }
    expect(await read('stock-ledger','19')).toHaveLength(13);
    const movements=await read('inventory-movement','19');
    expect(movements).toHaveLength(4);
    expect(movements.reduce((n,r)=>n+Number(r[1]),0)).toBe(13);
    expect(movements.reduce((n,r)=>n+Number(r[3]),0)).toBe(8);
    expect(await read('dead-stock','19')).toHaveLength(3);
    expect(await read('reorder-suggestions','19')).toHaveLength(3);
    expect((await read('warehouse-stock','20'))[0].slice(1)).toEqual([3,8,745,1630,885]);
    expect((await read('low-stock','19')).reduce((a,r)=>a+Number(r[8]),0)).toBe(1605);
    expect((await read('inventory-valuation','19')).reduce((a,r)=>a+Number(r[4]),0)).toBe(745);
  });
  it('R5 C10 concurrent draft conversion receives exactly once',async()=>{
    const s=await createShop(S.db,'convert');
    const id=s.tenantId;
    const productId=await s.product('Synthetic packet',45);
    const input={supplierId:s.vendorId,billNumber:'R5-Draft',billDate:new Date().toISOString().slice(0,10),
      items:[{productId,quantity:2,unitCost:45,subtotal:90,taxAmount:0,expiryDate:'2035-12-31'}],
      subtotal:90,taxTotal:0,totalAmount:90,paymentStatus:'Credit' as const,userId:s.owner};
    const api=S.procurement;
    const bill=await api.createPurchaseBill(id,{...input,saveAsDraft:true});
    const stock=async()=>Number((await S.db.query('SELECT sum(quantity_on_hand) q FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2',[id,productId]))[0].q);
    expect(await stock()).toBe(0);
    await expect(api.postPurchaseBill(id,bill,{...input,items:[]})).rejects.toThrow(/at least one/);
    const post=()=>api.postPurchaseBill(id,bill,input);
    const cancel=await api.createPurchaseBill(id,{...input,billNumber:'R6-cancel',saveAsDraft:true});
    await api.deletePurchaseBill(id,cancel);
    await expect(api.postPurchaseBill(id,cancel,{...input,billNumber:'R6-cancel'})).rejects.toThrow();
    expect(await stock()).toBe(0);
    const results=await Promise.allSettled([post(),post()]);
    const observed={accepted:results.filter(r=>r.status==='fulfilled').length,units:await stock()};
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R5 draft '+JSON.stringify(observed)+'\n');
    expect(observed).toEqual({accepted:1,units:2});
    await expect(post()).rejects.toThrow(/already posted/);
    await expect(api.deletePurchaseBill(id,bill)).rejects.toThrow();
    expect(await stock()).toBe(2);
    expect(Number((await api.getPurchaseBillById(id,bill)).balance_due)).toBe(90);
    expect(await accountNet(S.db,id,'11301')).toBe(90);
    expect(await accountNet(S.db,id,'21101')).toBe(-90);
    await assertBooks(S.db,id);
    const another={...input,billNumber:'R6-no-response'};
    const lostId=await api.createPurchaseBill(id,{...another,saveAsDraft:true});
    const send=()=>api.postPurchaseBill(id,lostId,another);
    await expect(send().then(()=>{throw Error('lost acknowledgement')})).rejects.toThrow('lost acknowledgement');
    await expect(send()).rejects.toThrow(/already posted/);
    const after={units:await stock(),billBalance:Number((await api.getPurchaseBillById(id,lostId)).balance_due),
      debit:await accountNet(S.db,id,'11301'),credit:await accountNet(S.db,id,'21101')};
    expect(after).toEqual({units:4,billBalance:90,debit:180,credit:-180});
    await assertBooks(S.db,id);
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R6 second bill after lost response '+JSON.stringify(after)+'\n');
  });
  it('R5 C8 undated, current, due buckets, partial and paid on Purchases',async()=>{
    const s=await createShop(S.db,'age'),id=s.tenantId;
    await S.db.query("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1",[id]);
    for(const age of [null,-1,0,1,30,31,60,61,91]){
      await S.db.query("INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,bill_date,due_date,total_amount,balance_due,paid_amount,is_posted,status) VALUES($1,$2,$3,now()-interval '100 days',(now() AT TIME ZONE 'Asia/Karachi')::date-$4::int,2065,$5::numeric,2065-$5::numeric,true,'Posted')",
        [id,s.vendorId,'AGE-'+age,age,age===91?0:age===1?1065:2065]);
    }
    const aging=await S.procurement.getAPAgingReport(id);
    expect(aging.rows).toHaveLength(8);
    expect(aging.summary).toEqual({current:6195,days30:3130,days60:4130,days90Plus:2065});
    expect(aging.rows.find((r:any)=>r.bill_number==='AGE-null')).toMatchObject({due_date:null,days_overdue:null});
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R5 AP '+JSON.stringify(aging.summary)+'\n');
  });
  it('R4 EXP recurring retries post once and keep the original source intact',async()=>{
    const {id,s}=await fixture(0);
    const api=S.expenses;
    const today=new Date().toISOString().slice(0,10);
    const account=await S.accounting.getOrCreateAccountByCode(id,'51990','Synthetic staff','Expense');
    await S.db.query("UPDATE accounts SET posting_role='operating_expense',posting_review='synthetic-R10' WHERE tenant_id=$1 AND id=$2",[id,account]);
    const cat=await api.createCategory(id,{name:'Synthetic Salaries',accountId:account});
    await expect(api.createCategory(id,{name:'synthetic salaries',accountId:account})).rejects.toThrow(/exists/);
    await api.updateCategory(id,cat.id,{isActive:false});
    expect((await api.getCategories(id)).some(c=>c.id===cat.id)).toBe(false);
    await api.updateCategory(id,cat.id,{isActive:true});
    expect((await api.getCategories(id)).some(c=>c.id===cat.id)).toBe(true);
    const input={categoryId:cat.id,amount:23,frequency:'monthly' as const,nextRunDate:today,
      payeeName:'Synthetic staff',paymentMethod:'BANK',paymentAccountId:s.bankId};
    await api.createRecurring(id,{...input,autoGenerate:false});
    const {id:active}=await api.createRecurring(id,{...input,autoGenerate:true});
    const run=()=>api.processDueRecurring(id,today,s.owner,'admin');
    const evidence=async()=>S.db.query("SELECT id,payee_name,amount::int n FROM expenses WHERE tenant_id=$1 AND category_id=$2",[id,cat.id]);
    expect((await api.processDueRecurring(id,'2025-01-01',s.owner,'admin')).created).toBe(0);
    const interrupted=vi.spyOn(api,'createExpenseInTransaction').mockRejectedValueOnce(Error('R4 test interrupted'));
    try{
      expect((await run()).created).toBe(0);
      expect(await evidence()).toEqual([]);
      expect((await api.listRecurring(id)).find(r=>r.id===active)?.lastGeneratedAt).toBeFalsy();
    }finally{interrupted.mockRestore()}
    const attempts=await Promise.all([run(),run()]);
    const posted=await evidence();
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R4 EXP concurrent calls '+attempts.map(x=>x.created).join('/')+' posted '+posted.length+'\n');
    expect(posted).toHaveLength(1);
    expect(await S.db.query('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND source_id=$2',[id,posted[0].id])).toEqual([{n:1}]);
    expect(posted[0]).toMatchObject({payee_name:'Synthetic staff',n:23});
    expect((await run()).created).toBe(0);
    expect((await api.listRecurring(id)).find(r=>r.id===active)?.lastGeneratedAt).toBeTruthy();
    expect(await api.getExpenseById(id,posted[0].id)).toBeTruthy();
    await expect(api.deleteExpense(id,posted[0].id)).rejects.toThrow(/posted/);
    expect(await evidence()).toEqual(posted);
  });
  it('R4 positive report samples keep identities, amounts, dates and failure redaction',async()=>{
    const shop=await createShop(S.db,'reports4');
    const tenantId=shop.tenantId;
    const sql=(text:string,...args:any[])=>S.db.query(text,[tenantId,...args]);
    const stamp='2026-12-19 11:00';
    await sql("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
    const [buyer]=await sql("INSERT INTO contacts(id,tenant_id,name,type) VALUES(uuid_generate_v4(),$1,'Synthetic B','customer') RETURNING id");
    await sql("INSERT INTO khata_ledger(tenant_id,customer_id,type,amount,created_at) VALUES($1,$2,'debit',75,$3),($1,$2,'credit',10,'2026-12-21 11:00')",buyer.id,stamp);
    const [sale]=await sql("INSERT INTO shop_sales(tenant_id,sale_number,subtotal,discount_total,tax_total,grand_total,payment_method,created_at,user_id,status,customer_id) VALUES($1,'Sample1',100,10,0,90,'Cash',$2,$3,'Completed',$4),($1,'Sample2',70,0,0,70,'Cash',$2,$3,'Completed',$4),($1,'Sample3',30,0,0,30,'Cash',$2,$3,'Void',$4) RETURNING id",stamp,shop.owner,buyer.id);
    await sql("INSERT INTO shop_sales_returns(tenant_id,return_number,original_sale_id,return_type,refund_method,total_return_amount,return_date) VALUES($1,'R449',$2,'PARTIAL','CASH',15,$3)",sale.id,stamp);
    await sql("INSERT INTO system_logs(tenant_id,module,error,created_at) VALUES($1,'Synthetic log','REDACT-ME',$2)",stamp);
    await sql("INSERT INTO categories(id,tenant_id,type,name,deleted_at) VALUES(uuid_generate_v4(),$1,'product','Archived',$2)",stamp);
    await S.accounting.getOrCreateAccountByCode(tenantId,'51990','Synthetic supplies','Expense');
    await sql("INSERT INTO expense_categories(tenant_id,name,account_id) SELECT $1,'Supplies',id FROM accounts WHERE tenant_id=$1 AND code LIKE '5%' LIMIT 1");
    await sql("INSERT INTO expenses(tenant_id,category_id,account_id,amount,expense_date) SELECT $1,id,account_id,17,'2026-12-19' FROM expense_categories WHERE tenant_id=$1 AND name='Supplies'");
    const product=await shop.product('R4 product',60);
    await sql("UPDATE shop_products SET average_cost=60 WHERE tenant_id=$1 AND id=$2",product);
    // Controlled historical read only. The current stock stays nonnegative.
    const neg=await shop.product('Prior gap',2);
    await sql("INSERT INTO shop_inventory(tenant_id,warehouse_id,product_id,quantity_on_hand) VALUES($1,$2,$3,0)",shop.warehouseId,neg);
    await sql("INSERT INTO shop_inventory_movements(tenant_id,warehouse_id,product_id,type,quantity,unit_cost,created_at) VALUES($1,$2,$3,'Adjustment',-1,2,$4),($1,$2,$3,'Adjustment',1,2,'2026-12-21 09:00')",shop.warehouseId,neg,stamp);
    await sql("INSERT INTO inventory_batches(tenant_id,product_id,warehouse_id,batch_no,quantity_received,quantity_remaining,created_at,updated_at,expiry_date) VALUES($1,$2,$3,'Batch1',12,12,$4,$4,'2030-12-31')",product,shop.warehouseId,stamp);
    const [bill]=await sql("INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,bill_date,total_amount,balance_due,paid_amount,is_posted) VALUES($1,$2,'UAT-PB-01',$3,2065,2065,0,true) RETURNING id",shop.vendorId,stamp);
    for(const [productId,n,cost] of [[product,12,60],[await shop.product('Tea',130),10,130],[await shop.product('Last',45),1,45]])
      await sql("INSERT INTO purchase_bill_items(tenant_id,purchase_bill_id,product_id,quantity,unit_cost,subtotal) VALUES($1,$2,$3,$4,$5,$6)",bill.id,productId,n,cost,Number(n)*Number(cost));
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const checks:Record<string,(number|string)[]>={
      'sales/discount-analysis':[10,1],'sales/refund-analysis':['R449',15],
      'financial/expense-analysis':['Supplies',17],'financial/accounts-receivable-aging':['Synthetic B',75],
      'customers/customer-ledger':['Synthetic B',75],'customers/customer-retention':['Synthetic B',2,160],
      'customers/customer-lifetime-value':['Synthetic B',160],'customers/customer-aging':['Synthetic B',75],
      'customers/repeat-purchase-analysis':['Synthetic B',2,160,1],
      'suppliers/supplier-ledger':['UAT-PB-01',2065],'suppliers/supplier-purchases':['UAT-PB-01',2065],
      'suppliers/purchase-trends':[2065,1],'suppliers/price-variance':[60,0],'suppliers/vendor-performance':[1,2065],
      'financial/accounts-payable-aging':['UAT-PB-01',2065],'suppliers/outstanding-payables':['UAT-PB-01',2065],
      'audit/void-transactions':['Sample3',30],'audit/cancelled-invoices':['Sample3',30],
      'audit/discount-audit':['Sample1',10],'audit/deleted-records':['Archived'],
      'audit/login-activity':['Synthetic log','Failure recorded'],'audit/failed-transactions':['Synthetic log','Failure recorded'],
      'audit/suspicious-activity-detection':[1,2],
      'inventory/negative-stock':['Prior gap',-1],'inventory/batch-tracking':['Batch1',12],'inventory/expiry-report':['Batch1',12]
    };
    for(const [key,required] of Object.entries(checks)){
      const [category,slug]=key.split('/');
      const date=slug==='expiry-report'?'2030-12-31':'2026-12-19';
      const result=await reportSnapshot(category,slug,{tenantId,dateFrom:date,dateTo:date,limit:500,offset:0});
      expect.soft(result.rows,key).toContainEqual(expect.arrayContaining(required));
      expect(JSON.stringify(result.rows)).not.toContain('REDACT-ME');
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.positive',JSON.stringify({edition:env.MYSHOP_EDITION,key,date,required,rows:result.rows})+'\n');
    }
    if(env.R5_TOUR){
      const t=await terminal(S.db,shop);
      const [{branch_id}]=await sql('SELECT branch_id FROM shop_terminals WHERE tenant_id=$1 AND id=$2',t);
      await sql("UPDATE shop_sales SET branch_id=$2 WHERE tenant_id=$1",branch_id);
      await sql("UPDATE shop_sales_returns SET branch_id=$2 WHERE tenant_id=$1",branch_id);
      await sql("UPDATE expenses SET branch_id=$2 WHERE tenant_id=$1",branch_id);
      await sql("UPDATE shop_products SET retail_price=120 WHERE tenant_id=$1 AND id=$2",product);
      await sql("INSERT INTO shop_sale_items(tenant_id,sale_id,product_id,quantity,unit_price,subtotal,unit_cost_at_sale) VALUES($1,$2,$3,1,100,100,60)",sale.id,product);
      await sql("INSERT INTO cashier_shifts(tenant_id,cashier_id,terminal_id,opening_time,closing_time,opening_cash,status,variance_amount,variance_reason) VALUES($1,$2,$3,'2026-12-19 05:00','2026-12-19 06:00',100,'closed',7,'Till count')",shop.owner,t);
      const selected=Object.fromEntries(Object.entries(checks).filter(([key])=>["sales/discount-analysis","sales/refund-analysis","inventory/negative-stock","inventory/expiry-report","financial/expense-analysis","financial/accounts-receivable-aging","customers/customer-ledger","customers/customer-aging","cash_shift/cash-difference-report","audit/void-transactions","audit/cancelled-invoices","audit/discount-audit","audit/price-override-audit","audit/login-activity","audit/deleted-records","audit/failed-transactions","audit/suspicious-activity-detection"].includes(key)));
      selected['audit/price-override-audit']=['Sample1',100,120,-20];
      selected['cash_shift/cash-difference-report']=['Till count',7];
      expect(Object.keys(selected)).toHaveLength(17);
      await r5Tour(shop,t,'positive',selected);
    }
  },240000);
  it('R7-02 ledger, AP and historical cutoff use the shop calendar',async()=>{
    const shop=await createShop(S.db,'calendar');
    const tenantId=shop.tenantId;
    const sql=(text:string,...args:any[])=>S.db.query(text,[tenantId,...args]);
    await sql("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
    const dates=[1,0,-1,30,31,60,61,90,91,null];
    for(const days of dates){
      await sql(`INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,bill_date,due_date,total_amount,balance_due,paid_amount,is_posted)
        VALUES($1,$2,$3,CASE WHEN $3='CAL-1' THEN timestamp '2026-12-19 08:00' ELSE timestamp '2026-09-01 08:00' END,DATE '2026-12-21' - $4::int,$5,$5,0,true)`,
        shop.vendorId,'CAL-'+String(days),days,days===1?935:10);
    }
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    vi.useFakeTimers({toFake:['Date']});
    try{
      vi.setSystemTime(new Date('2026-12-20T19:30:00Z'));
      const ap=await S.procurement.getAPAgingReport(tenantId);
      const ledger=await S.procurement.getSupplierLedger(tenantId,shop.vendorId);
      const central=await reportSnapshot('financial','accounts-payable-aging',{tenantId,dateFrom:'2026-12-21',dateTo:'2026-12-21',limit:500,offset:0});
      expect(ap.summary).toEqual({current:30,days30:945,days60:20,days90Plus:30});
      for(const d of dates){
        const a=ap.rows.find((v:any)=>v.bill_number==='CAL-'+d);
        expect(a.days_overdue).toBe(d===null?null:Math.max(0,d));
        const row=central.rows.find(v=>v[1]===a.bill_number)!;
        expect(row[3]).toBe(a.due_date||'Due date not set');
        expect(row[5]).toBe(a.days_overdue);
      }
      if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.calendar',JSON.stringify({edition:env.MYSHOP_EDITION,ap,ledger,central})+'\n');
    }finally{vi.useRealTimers()}
    if(env.R5_TOUR){
      const t=await terminal(S.db,shop);
      vi.useFakeTimers({toFake:['Date']});
      try{
        vi.setSystemTime(new Date('2026-12-20T19:30:00Z'));
        await r5Tour(shop,t,'calendar',{ids:[shop.vendorId]});
      }finally{vi.useRealTimers()}
    }
  },160000);
  it('R3 payable cutoff excludes future allocations and undated invoices have no late days',async()=>{
    const shop=await createShop(S.db,'payable');
    const tenantId=shop.tenantId;
    const sql=(text:string,...args:any[])=>S.db.query(text,[tenantId,...args]);
    await sql("UPDATE tenants SET timezone='Asia/Karachi' WHERE id=$1");
    const [bill]=await sql("INSERT INTO purchase_bills(tenant_id,supplier_id,bill_number,bill_date,total_amount,balance_due,paid_amount,is_posted) VALUES($1,$2,'UAT-PB-01','2026-12-19 08:00',2065,1065,1000,true) RETURNING id",shop.vendorId);
    const [payment]=await sql("INSERT INTO supplier_payments(tenant_id,supplier_id,amount,payment_date,payment_method) VALUES($1,$2,1000,'2026-12-21 08:00','Bank') RETURNING id",shop.vendorId);
    await sql('INSERT INTO purchase_bill_payments(tenant_id,purchase_bill_id,supplier_payment_id,amount) VALUES($1,$2,$3,1000)',bill.id,payment.id);
    const {reportSnapshot}=await import('../services/reporting/reportQueryRunner.js');
    const cut=async(day:string,slug='accounts-payable-aging')=>{
      const d='2026-12-'+day;
      return (await reportSnapshot(slug==='accounts-payable-aging'?'financial':'suppliers',slug,{tenantId,dateFrom:d,dateTo:d,limit:500,offset:0})).rows;
    };
    for(const slug of ['accounts-payable-aging','outstanding-payables']){
      expect(await cut('18',slug)).toEqual([]);
      for(const day of ['19','20'])expect((await cut(day,slug))[0].slice(2)).toEqual([2065,'Due date not set','2026-12-19',null]);
      expect((await cut('21',slug))[0][2]).toBe(1065);
    }
    expect((await cut('20','supplier-ledger'))[0].at(-1)).toBe(2065);
    expect((await cut('21','supplier-ledger')).at(-1)?.at(-1)).toBe(1065);
    const snapshots=[];
    for(const d of ['18','19','20','21'])snapshots.push({d,ap:await cut(d),ledger:await cut(d,'supplier-ledger')});
    await sql("UPDATE shop_vendors SET name='Al-Noor Traders II' WHERE tenant_id=$1 AND id<>$2",shop.vendorId);
    await sql("UPDATE supplier_payments SET reference='Ref-Dec21' WHERE tenant_id=$1");
    const ledger=await S.procurement.getSupplierLedger(tenantId,shop.vendorId);
    expect(ledger.allocations).toMatchObject([{supplier_payment_id:payment.id,purchase_bill_id:bill.id}]);
    expect(ledger.outstandingBySupplier[shop.vendorId]).toBe(1065);
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.source',JSON.stringify({edition:env.MYSHOP_EDITION,snapshots,ledger})+'\n');
    if(env.R5_TOUR)await r5Tour(shop,await terminal(S.db,shop),'supplier',{ids:[shop.vendorId,bill.id,payment.id]});
    await sql("UPDATE purchase_bills SET due_date='2026-12-20 09:00' WHERE tenant_id=$1");
    expect((await cut('19'))[0].at(-1)).toBe(0);
    expect((await cut('20'))[0].at(-1)).toBe(0);
    expect((await cut('21'))[0].at(-1)).toBe(1);
  },120000);
  it('INV warehouse guard, concurrent unbatched deductions and idempotent retry',async()=>{
    const s=await createShop(S.db,'inventory');
    const id=s.tenantId,productId=await s.product('Stock',60);
    const adjust=(quantity:number,referenceId:string=crypto.randomUUID(),expectedOnHand?:number)=>S.shop.adjustInventory(id,{type:'Adjustment',warehouseId:s.warehouseId,productId,quantity,referenceId,userId:s.owner,expectedOnHand});
    await expect(adjust(-1)).rejects.toThrow(/Insufficient/);
    await adjust(3);
    await expect(adjust(-4)).rejects.toThrow(/Insufficient/);
    const key=crypto.randomUUID();
    await Promise.all([adjust(-1,key,3),adjust(-1,key,3)]);
    await expect(adjust(-1,crypto.randomUUID(),3)).rejects.toThrow(/changed/);
    const race=await Promise.allSettled([adjust(-2),adjust(-2)]);
    expect(race.filter(v=>v.status==='fulfilled')).toHaveLength(1);
    const rows=await S.shop.getInventoryMovements(id,productId);
    expect(rows).toHaveLength(3);
    expect(Number(rows[0].warehouse_on_hand)).toBe(0);
  });
  it('R8 feedback persists scoped product fields and counts requests separately from buyers',async()=>{
    const {id}=await fixture(0), other=(await fixture(0)).id
    const {CustomerFeedbackService}=await import('../services/customerFeedbackService.js')
    const api=new CustomerFeedbackService()
    const buyers=[crypto.randomUUID(),crypto.randomUUID()]
    for(const [i,b] of buyers.entries()){
      await S.db.query("INSERT INTO customers(id,tenant_id,name,phone_number,created_from) VALUES($1,$2,'Synthetic buyer',$3,'MOBILE')",[b,id,'0300000000'+i])
      await S.db.query("INSERT INTO mobile_customers(id,tenant_id,name,phone) VALUES($1,$2,'Synthetic buyer',$3)",[b,id,'0300000000'+i])
    }
    const submit=(buyer:string)=>api.submitFeedback(id,buyer,{feedbackType:'product_request',productRequest:{
      productName:'Synthetic tea',brand:'Test brand',notes:'2 packs',barcode:'TEST42'}})
    const first=await submit(buyers[0])
    expect((await api.getFeedbackById(id,first.id,buyers[0])).product_request).toMatchObject({notes:'2 packs',barcode:'TEST42'})
    await expect(api.getFeedbackById(id,first.id,buyers[1])).rejects.toMatchObject({statusCode:404})
    await expect(api.getFeedbackById(other,first.id,buyers[0])).rejects.toMatchObject({statusCode:404})
    expect((await api.getProductRequestAnalytics(id)).summary.total_requests).toBe(1)
    await submit(buyers[1]); await submit(buyers[0])
    expect((await api.getProductRequestAnalytics(id)).topProducts).toMatchObject([{request_count:3,customer_count:2,high_demand:true}])
    expect((await api.getProductRequestAnalytics(other)).summary.total_requests).toBe(0)
  })

  it('R8 FEFO partitions reservations and undated lots by warehouse',async()=>{
    const s=await createShop(S.db,'expiry8'),id=s.tenantId,productId=await s.product('Two sites',60);
    const [other]=await S.db.query("INSERT INTO shop_warehouses(tenant_id,name,code) VALUES($1,'Annex','ANNEX') RETURNING id",[id]);
    for(const [w,held] of [[s.warehouseId,3],[other.id,0]]){
      await S.db.query(`INSERT INTO shop_inventory(tenant_id,product_id,warehouse_id,quantity_on_hand,quantity_reserved)
        VALUES($1,$2,$3,9,$4) ON CONFLICT(tenant_id,product_id,warehouse_id) DO UPDATE SET quantity_on_hand=9,quantity_reserved=$4`,[id,productId,w,held]);
      for(const [batch,n,expiry] of [['empty',0,'2029-10-01'],['past',1,'2020-01-01'],['first',3,'2030-01-01'],['next',2,'2030-02-01'],['undated',3,null]]){
        await S.db.query(`INSERT INTO inventory_batches(tenant_id,product_id,warehouse_id,batch_no,quantity_received,quantity_remaining,created_at,updated_at,expiry_date)
          VALUES($1,$2,$3,$4,3,$5,NOW(),NOW(),$6)`,[id,productId,w,batch+'-'+w,n,expiry]);
      }
    }
    const row=(await S.shop.listInventorySkus(id,{forPos:true})).items.find((x:any)=>x.id===productId)
    expect(Number(row.available)).toBe(13)
    expect(row.warehouse_expiry).toEqual({[s.warehouseId]:'2030-02-01',[other.id]:'2030-01-01'})
    expect(row.nearest_expiry).toBe('2030-01-01')
    if(env.R2_SALES)require('node:fs').appendFileSync(env.R2_SALES+'.pg','R8 FEFO '+env.MYSHOP_EDITION+' first lot reserved, main Feb 1, annex Jan 1, total available 13. Expired and depleted ignored.\n')
  });
  it('INV SKU expiry outside 30 days and business reference',async()=>{
    const s=await createShop(S.db,'inventory'),id=s.tenantId,productId=await s.product('Stock',60);
    await purchase(S.procurement,s,[{productId,qty:3,cost:60,expiry:'2030-12-31'}]);
    const page=await S.shop.listInventorySkus(id,{forPos:true});
    expect(page.items[0].nearest_expiry).toBe('2030-12-31');
    const rows=await S.shop.getInventoryMovements(id,productId);
    expect(rows[0].business_ref).toMatch(/^PB-/);
    await expect(S.shop.adjustInventory(id,{type:'Adjustment',warehouseId:s.warehouseId,productId,quantity:-4,userId:s.owner})).rejects.toThrow(/Insufficient/);
  });
});
