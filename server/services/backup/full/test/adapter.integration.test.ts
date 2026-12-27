/**
 * FB-2 schema-91 adapter (decision D8): a backup is exported from a database SHAPED LIKE Cloud production (migration level 91, a lineage
 * that forked from the Standalone schema) without ever migrating it, and the export refuses, instead of dropping silently, whatever the
 * Standalone schema cannot hold. See cloudShape.ts for exactly which differences are reproduced.
 *
 * Needs a clean, migrated, idle template database (default `fb_tpl`, override with FB_TEMPLATE_DB): see docs/revamp/FULL-BACKUP-FORMAT-V1.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBackup } from '../container.js';
import { ExportBlocked, exportShopBackup } from '../exporter.js';
import { LocalFilesSource } from '../files.js';
import { CLOUD_ONLY_COLUMNS, CLOUD_ONLY_TABLES, STANDALONE_ONLY_COLUMNS, STANDALONE_ONLY_TABLES, createCloudLineageDb, dropDb } from './cloudShape.js';

const base = process.env.TEST_DATABASE_URL;
const TEMPLATE = process.env.FB_TEMPLATE_DB ?? 'fb_tpl';
const NAME = `fb_cloud_${process.pid}`;
const PASS = 'a long test passphrase for the adapter';
const TENANT = 'tenant_cloud_shop_1';

describe.skipIf(!base)('FB-2: the schema-91 (Cloud lineage) adapter on a Cloud-shaped database', () => {
  let url = '';
  let c: pg.Client;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb2-ad-'));
  const q = async (sql: string, p?: any[]) => (await c.query(sql, p)).rows;

  const run = (name: string, extra: Partial<Parameters<typeof exportShopBackup>[0]> = {}) =>
    exportShopBackup({
      connectionString: url, tenantId: TENANT, outPath: path.join(dir, `${name}.myshopbackup`), passphrase: PASS, kdf: { m: 65536, t: 2 },
      files: new LocalFilesSource(path.join(dir, 'uploads')), source: { edition: 'cloud', appVersion: '1.2.10' }, toolVersion: 'test', stageDir: path.join(dir, `st-${name}`), ...extra,
    });
  const blocked = async (name: string) => { const e = await run(name).catch((x) => x); expect(e, 'must be blocked').toBeInstanceOf(ExportBlocked); return e as ExportBlocked; };

  beforeAll(async () => {
    url = await createCloudLineageDb(base!, TEMPLATE, NAME);
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await q(`INSERT INTO tenants (id, name, email, slug, timezone) VALUES ($1, 'Cloud Shop', 'c@example.invalid', 'cloud-shop', 'Asia/Karachi')`, [TENANT]);
    await q(`INSERT INTO users (id, tenant_id, username, name, role, password) VALUES ('cu1', $1, 'admin', 'Admin', 'admin', 'hash-that-must-not-travel')`, [TENANT]);
    const wh = (await q(`INSERT INTO shop_warehouses (tenant_id, name, code) VALUES ($1, 'Main Store', 'MAIN') RETURNING id`, [TENANT]))[0].id;
    const p = (await q(`INSERT INTO shop_products (tenant_id, name, sku, retail_price, cost_price) VALUES ($1, 'Rice', 'RICE', 150, 100) RETURNING id`, [TENANT]))[0].id;
    await q(`INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand) VALUES ($1, $2, $3, 10)`, [TENANT, p, wh]);
    await q(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, quantity_received, quantity_remaining, cost_price) VALUES ($1, $2, $3, 'B1', 10, 10, 100)`, [TENANT, p, wh]);
    const s = (await q(`INSERT INTO shop_sales (tenant_id, sale_number, subtotal, tax_total, grand_total, payment_method, created_at) VALUES ($1, 'S-1', 150, 0, 150, 'Cash', '2026-10-14 16:41:47.711858') RETURNING id`, [TENANT]))[0].id;
    await q(`INSERT INTO shop_sale_items (tenant_id, sale_id, product_id, quantity, unit_price, subtotal) VALUES ($1, $2, $3, 1, 150, 150)`, [TENANT, s, p]);
    await q(`INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id) VALUES ($1, $2, $3, 'Sale', -1, $4)`, [TENANT, p, wh, s]);
    await q(`INSERT INTO contacts (id, tenant_id, name, type) VALUES ('cc1', $1, 'Ahmed', 'Customer')`, [TENANT]);
    await q(`INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, order_id) VALUES ($1, 'cc1', 'debit', 150, $2)`, [TENANT, s]);
    await q(`INSERT INTO shop_policies (tenant_id) VALUES ($1)`, [TENANT]);
    await q(`INSERT INTO customer_favorites (tenant_id) VALUES ($1), ($1)`, [TENANT]);
    fs.mkdirSync(path.join(dir, 'uploads', 'product'), { recursive: true });
  });
  afterAll(async () => {
    await c?.end().catch(() => undefined);
    await dropDb(base!, NAME);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the fixture really is shaped like Cloud: Standalone-only structures gone, Cloud-only ones present, level 91', async () => {
    for (const t of STANDALONE_ONLY_TABLES) expect((await q(`SELECT to_regclass($1) AS r`, [`public.${t}`]))[0].r, t).toBeNull();
    for (const t of CLOUD_ONLY_TABLES) expect((await q(`SELECT to_regclass($1) AS r`, [`public.${t}`]))[0].r, t).not.toBeNull();
    expect((await q(`SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'cash_source'`))[0].n).toBe(0);
    expect(STANDALONE_ONLY_COLUMNS.length).toBe(74); // 71 from the census + the 3 restored_historical markers of migration 113
    expect(Object.values(CLOUD_ONLY_COLUMNS).flat().length).toBe(25); // 24 default-proven + khata_ledger.updated_at
    expect((await q(`SELECT current_setting('TimeZone') AS z`))[0].z).toBe('UTC');
    expect((await q(`SELECT MAX(NULLIF(regexp_replace(name, '^([0-9]+).*$', '\\1'), name)::int) AS m FROM schema_migrations`))[0].m).toBe(91);
  });

  it('exports: lineage, level, adapter, source zone (UTC, from the database setting), every proof, every disclosure', async () => {
    const r = await run('ok');
    const rd = await openBackup(r.outPath, { passphrase: PASS });
    const m = await rd.manifest();
    const entries = new Map<string, Buffer>();
    for await (const e of rd.entries()) entries.set(e.name, await e.buffer());
    await rd.close();
    expect(m.source.schema).toMatchObject({ lineage: 'cloud', migrationLevel: 91 });
    expect(m.adapter).toEqual({ id: 'cloud-lineage', version: 1 });
    expect(m.source).toMatchObject({ databaseTimezone: 'UTC', databaseTimezoneEvidence: 'database-level TimeZone setting', businessTimezone: 'Asia/Karachi' });
    expect(m.timestampPolicy).toEqual({ id: 'storage-zone-preserve', version: 1, storageZone: 'UTC', businessZone: 'Asia/Karachi' });
    // the 24 default-proven source-only columns and the one disclosed technical drop
    const proven = m.exclusions.sourceOnly.filter((s) => s.kind === 'column');
    expect(proven.length).toBe(24);
    for (const s of proven) expect(s.proof).toBe('every row holds the column default');
    expect(m.exclusions.columns.find((x) => x.table === 'khata_ledger' && x.column === 'updated_at')?.reason).toMatch(/record-maintenance time/);
    // the source-only tables: favourites excluded and counted, the others proven empty
    expect(m.exclusions.tables.find((t) => t.name === 'customer_favorites')).toMatchObject({ rows: 2, class: 'EXCLUDE' });
    expect(m.exclusions.sourceOnly.filter((s) => s.kind === 'table' && /no rows/.test(s.proof)).length).toBe(6);
    // tables the source does not have are absent from the data, recorded as such, and measured as 0 by the controls
    const schema = JSON.parse(entries.get('data/_schema.json')!.toString('utf8'));
    expect(schema.absentTables).toEqual(expect.arrayContaining(['held_sales', 'cogs_adjustments', 'sale_batch_allocations', 'day_close_steps', 'cash_opening_balances']));
    expect(m.tables.some((t) => t.name === 'held_sales')).toBe(false);
    const controls = JSON.parse(entries.get('controls.json')!.toString('utf8')).controls as { key: string; value: string }[];
    expect(controls.find((x) => x.key === 'rows.held_sales')?.value).toBe('0');
    expect(controls.find((x) => x.key === 'rows.shop_sales')?.value).toBe('1');
    // timestamps travel verbatim as the wall-clock text, with microseconds
    const sales = entries.get('data/shop_sales.ndjson')!.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(sales[0].created_at).toBe('2026-10-14 16:41:47.711858');
    // the secret never travels; the Cloud-only column is not in the rows
    const users = entries.get('data/users.ndjson')!.toString('utf8');
    expect(users).not.toContain('hash-that-must-not-travel');
    expect(entries.get('data/shop_products.ndjson')!.toString('utf8')).not.toContain('allow_amount_sales');
    // the rows the Standalone schema will give defaults to are listed per table
    expect(schema.tables.shop_sales.absentInSource).toEqual(expect.arrayContaining(['cash_source', 'held_sale_id', 'correction_status']));
  });

  it('a Cloud-only column that holds data is refused, not dropped (flexible units, expiry fields, legacy batch quantity)', async () => {
    const cases: [string, string, string, string][] = [
      ['UPDATE shop_products SET is_perishable = TRUE WHERE tenant_id = $1', 'UPDATE shop_products SET is_perishable = FALSE WHERE tenant_id = $1', 'shop_products', 'is_perishable'],
      ["UPDATE shop_sale_items SET unit_name = 'carton' WHERE tenant_id = $1", 'UPDATE shop_sale_items SET unit_name = NULL WHERE tenant_id = $1', 'shop_sale_items', 'unit_name'],
      ["UPDATE shop_inventory_movements SET batch_id = 'x' WHERE tenant_id = $1", 'UPDATE shop_inventory_movements SET batch_id = NULL WHERE tenant_id = $1', 'shop_inventory_movements', 'batch_id'],
      ['UPDATE inventory_batches SET quantity = 7 WHERE tenant_id = $1', 'UPDATE inventory_batches SET quantity = 0 WHERE tenant_id = $1', 'inventory_batches', 'quantity'],
      ['UPDATE shop_policies SET expiry_alert_days = 30 WHERE tenant_id = $1', 'UPDATE shop_policies SET expiry_alert_days = 7 WHERE tenant_id = $1', 'shop_policies', 'expiry_alert_days'],
    ];
    for (const [bad, fix, table, column] of cases) {
      await q(bad, [TENANT]);
      try {
        const e = await blocked(`data-${column}`);
        expect(e.code).toBe('SCHEMA_NOT_UNDERSTOOD');
        const f = e.findings.find((x) => x.code === 'SOURCE_ONLY_DATA' && x.table === table && x.column === column);
        expect(f, `${table}.${column}`).toBeTruthy();
        expect(f!.message).toMatch(/cannot hold; the backup refuses to drop it silently/);
        expect(fs.existsSync(path.join(dir, `data-${column}.myshopbackup`))).toBe(false);
      } finally { await q(fix, [TENANT]); }
    }
    expect((await run('after-fix')).stats.rows).toBeGreaterThan(5);
  });

  it('a source that changed after the adapter was written is refused: unknown column, unknown table, source-only table with data', async () => {
    await q(`ALTER TABLE contacts ADD COLUMN surprise text`);
    try { expect((await blocked('unknown-col')).findings.some((f) => f.code === 'UNKNOWN_SOURCE_COLUMN' && f.table === 'contacts' && f.column === 'surprise')).toBe(true); }
    finally { await q(`ALTER TABLE contacts DROP COLUMN surprise`); }
    await q(`CREATE TABLE brand_new_feature (id text, tenant_id text)`);
    try { expect((await blocked('unknown-table')).findings.some((f) => f.code === 'UNKNOWN_SOURCE_TABLE' && f.table === 'brand_new_feature')).toBe(true); }
    finally { await q(`DROP TABLE brand_new_feature`); }
    await q(`INSERT INTO khata_customers (tenant_id) VALUES ($1)`, [TENANT]);
    try { expect((await blocked('has-data')).findings.some((f) => f.code === 'SOURCE_ONLY_TABLE_HAS_DATA' && f.table === 'khata_customers')).toBe(true); }
    finally { await q(`DELETE FROM khata_customers WHERE tenant_id = $1`, [TENANT]); }
    // a secret-looking column added to a carried table is never exported
    await q(`ALTER TABLE contacts ADD COLUMN api_key text`);
    try { expect((await blocked('secret-col')).findings.some((f) => f.table === 'contacts' && f.column === 'api_key')).toBe(true); }
    finally { await q(`ALTER TABLE contacts DROP COLUMN api_key`); }
  });

  it('a newer or older source schema fails before anything is read, with the reason', async () => {
    await q(`INSERT INTO schema_migrations (name) VALUES ('092-a-newer-cloud-migration.sql')`);
    try {
      const e = await blocked('newer');
      expect(e.code).toBe('NO_ADAPTER');
      expect(e.message).toMatch(/newer than this MyShop understands \(up to 91\)/);
    } finally { await q(`DELETE FROM schema_migrations WHERE name = '092-a-newer-cloud-migration.sql'`); }
    await q(`DELETE FROM schema_migrations WHERE name ~ '^09[01]'`);
    try {
      const e = await blocked('older');
      expect(e.message).toMatch(/older than this MyShop understands/);
    } finally { await q(`INSERT INTO schema_migrations (name) VALUES ('090-shop-settings-and-section-locks.sql'), ('091-corrections-engine.sql')`); }
    expect((await run('level-restored')).stats.rows).toBeGreaterThan(5);
  });

  it('a Cloud shop is never exported without a passphrase', async () => {
    await expect(run('plain', { passphrase: undefined })).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
  });
});
