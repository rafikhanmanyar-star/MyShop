/**
 * FB-3 physical: a real shop database, the real pg_dump/pg_restore, real files. Back up -> export as one encrypted `.myshopbackup` -> change the
 * shop (rows, a picture, a category icon, an expense attachment) -> import the file -> the ordinary restore returns EVERYTHING to the backup.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE) and the template database (see seededTemplate.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';



const base = process.env.TEST_DATABASE_URL;
const PASS = require('node:crypto').randomUUID();

describe.skipIf(!base||!process.env.R9_NOTIFY)('FB-3 physical: whole-database backup file (real PostgreSQL, real files)', () => {
  const name = `fb_db_${process.pid}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb3p-'));
  const saved = { ...process.env };
  const cwd = process.cwd();
  let url = '';
  let svc: any;
  const q = async (sql: string, p: unknown[] = []) => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { return (await c.query(sql, p)).rows; } finally { await c.end(); }
  };
  const up = (...p: string[]) => path.join(root, 'uploads', ...p);

  beforeAll(async () => {
    const target=new URL(base!);
    if(target.hostname!=='127.0.0.1'||target.username!=='proof_root'||target.pathname!=='/group_a_'+process.env.MYSHOP_EDITION||!/^group_a_(network|simple)$/.test(target.pathname.slice(1)))throw Error('wrong target');
    url=base!;
    expect((await q("show data_directory"))[0].data_directory.replaceAll('\\','/')).toBe(process.env.PROOF_DATA_DIR?.replaceAll('\\','/'));
    expect((await q("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'"))[0].n).toBe(0);
    process.env.DATABASE_URL=url;
    const {runMigrations}=await import('../../../../scripts/run-migrations.js');
    await runMigrations();
    const {createShop,services,purchase}=await import('../../../corrections/test/kit.js');
    const service=await services();
    const s=await createShop(service.db,'fb5');
    const probe=process.env.R9_NOTIFY
    expect(['record','drain']).toContain(probe)
    const pending=new Set<Promise<any>>()
    const exec=service.db.execute.bind(service.db)
    const mark=(stage:string)=>console.log('R9_NOTICE '+JSON.stringify({probe,stage,elapsed:Date.now()-begin,pending:pending.size,mode:process.env.MYSHOP_EDITION}))
    const begin=Date.now()
    const wrap=vi.spyOn(service.db,'execute').mockImplementation((sql:any,...args:any[])=>{
      if(!String(sql).includes('pg_notify'))return exec(sql,...args)
      const p=exec(sql,...args)
      pending.add(p);mark('dispatch')
      p.then(()=>{pending.delete(p);mark('ack')},()=>{pending.delete(p);mark('failure')})
      return p
    })
    const pid=await s.product('Tea',130);
    await purchase(service.procurement,s,[{productId:pid,qty:2,cost:130}]);
    mark('purchase-returned')
    if(probe==='drain')await Promise.all([...pending])
    mark('closing-pool')
    await service.db.close()
    mark('closed')
    wrap.mockRestore()
    const pool=new pg.Pool({connectionString:url});
    try{
      if(target.pathname==='/group_a_simple'){
        await pool.query('CREATE ROLE hybrid_editor NOLOGIN; CREATE ROLE hybrid_worker NOLOGIN; CREATE ROLE hybrid_control NOLOGIN; CREATE ROLE hybrid_reader NOLOGIN');
      }
      await (await import('../../../../hybrid/migrate.js')).migrateFoundation(pool,'shop');
      await (await import('../../../../hybrid/orderSchema.js')).migrateOrders(pool,'shop');
    }finally{await pool.end()}
    fs.mkdirSync(up('product'), { recursive: true });
    fs.mkdirSync(up('category'), { recursive: true });
    fs.mkdirSync(up('expense'), { recursive: true });
    process.chdir(root);
    Object.assign(process.env, { DATABASE_URL: url, BACKUP_DIR: path.join(root, 'backups'), MYSHOP_APP_VERSION: '1.2.12' });
    vi.resetModules();
    const m = await import('../../../backupService.js');
    svc = m.getBackupService();
  }, 120_000);

  afterAll(async () => {
    process.chdir(cwd);
    try { const d = await import('../../../databaseService.js'); await d.getDatabaseService().close(); } catch { /* not opened */ }

    if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('myshop-fb3p-')||fs.lstatSync(root).isSymbolicLink())throw Error('temporary root guard');
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    vi.resetModules();
  }, 60_000);

  async function restoredState(){
    const state:Record<string,unknown>={};
    for(const t of ['tenants','users','shop_products','purchase_bills','ledger_entries','journal_entries','shop_inventory','cashier_shifts','shop_bank_accounts','hybrid.receipts']){
      state[t]=await q('SELECT count(*)::int n, md5(string_agg(x::text, chr(10) ORDER BY x::text)) digest FROM '+t+' x');
    }
    state.permissions=await q("SELECT n.nspname,c.relname,pg_get_userbyid(c.relowner) role,c.relacl::text,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname='hybrid' AND relkind IN ('r','S') ORDER BY 1,2");
    return state;
  }
  it('export, change everything, import and restore: database and all three upload folders return to the backup', async () => {
    const tenant = (await q('SELECT id FROM tenants'))[0].id;
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price, image_url) VALUES ($1, 'Rice', 'R-1', 150, 100, '/uploads/product/rice.jpg')`, [tenant]);
    fs.writeFileSync(up('product', 'rice.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
    fs.writeFileSync(up('category', 'grocery.png'), Buffer.from('category-icon'));
    fs.writeFileSync(up('expense', 'rent.pdf'), Buffer.from('rent-receipt'));
    const original=await restoredState();
    const made = await svc.createBackup('manual');
    const out = path.join(root, 'shop.myshopbackup');
    const ex = await svc.exportFull(made.filename, out, PASS);
    expect(ex.files).toBe(3);
    expect(fs.statSync(out).size).toBeGreaterThan(made.sizeInBytes);

    // the shop moves on: a new sale-side row, a changed picture, a deleted category icon, a new expense attachment
    await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Added later', 'R-2', 10, 5)`, [tenant]);
    fs.writeFileSync(up('product', 'rice.jpg'), Buffer.from('changed'));
    fs.rmSync(up('category', 'grocery.png'));
    fs.writeFileSync(up('expense', 'fuel.pdf'), Buffer.from('later'));

    const imp = await svc.importFull(out, PASS);
    expect(imp.files).toBe(3);
    console.log('R9_NOTICE restore starts')
    const r = await svc.restoreBackup(imp.filename);
    expect(r.preRestore).toMatch(/pre-restore\.dump$/);
    expect(r.pictures).toMatchObject({ restored: 2 });
    expect(await restoredState()).toEqual(original);
    console.log('R9_NOTICE restored state matched')
    expect(fs.readFileSync(up('product', 'rice.jpg'))).toEqual(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
    expect(fs.readFileSync(up('category', 'grocery.png')).toString()).toBe('category-icon');
    expect(fs.readFileSync(up('expense', 'rent.pdf')).toString()).toBe('rent-receipt');
    expect(fs.existsSync(up('expense', 'fuel.pdf'))).toBe(false);
  }, 240_000);

  it('a wrong passphrase is refused without touching the shop', async () => {
    const before = (await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n;
    await expect(svc.importFull(path.join(root, 'shop.myshopbackup'), 'not the passphrase at all')).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    expect((await q('SELECT COUNT(*)::int AS n FROM shop_products'))[0].n).toBe(before);
    const listing = fs.readdirSync(path.join(root, 'backups')).filter((n) => n.includes('-imported_'));
    expect(listing.length).toBe(3); // dump, sidecar, files folder of the one import above; nothing from the refused attempt
  });
});
