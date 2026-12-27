/**
 * Test helper: a database SHAPED LIKE the Cloud production schema (migration level 91, the lineage that forked from the Standalone one),
 * built from a clean migrated template. No production data and no production access: it applies exactly the differences the real
 * census found (docs/revamp/reports/full-shop-backup-audit/phase2/schema-diff.txt):
 *   - 18 tables and 71 columns that only the Standalone schema has are removed;
 *   - 25 columns and 7 tables that only the Cloud schema has are added, with their real defaults;
 *   - schema_migrations says 91 (104 applied, the 12 Cloud-only migrations included), and the database zone is UTC with no recorded convention.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STANDALONE_ONLY_COLUMNS: string[] = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'standalone-only-columns.json'), 'utf8'));

export const STANDALONE_ONLY_TABLES = [
  'backup_settings', 'cash_opening_balances', 'cash_reconciliations', 'cogs_adjustment_allocations', 'cogs_adjustments', 'day_cash_transfers', 'day_close_steps',
  'day_count_corrections', 'db_conventions', 'held_sales', 'idempotency_keys', 'migration_package_attempts', 'migration_package_items', 'migration_packages', 'pos_approvals',
  'sale_batch_allocations', 'shift_overage_settlements', 'terminal_pair_requests', 'restore_records',
];

export const CLOUD_ONLY_COLUMNS: Record<string, string[]> = {
  shop_products: ['secondary_unit_name text', 'secondary_unit_factor numeric', 'allow_amount_sales boolean DEFAULT true', 'is_perishable boolean DEFAULT false', 'default_shelf_life_days integer'],
  shop_sale_items: ['sale_unit_id text', 'sale_unit_name text', 'sale_conversion_factor numeric DEFAULT 1.0', 'base_quantity numeric', 'is_amount_based boolean DEFAULT false', 'sale_amount numeric', 'unit_name text', 'unit_quantity numeric'],
  shop_inventory_movements: ['unit_id text', 'conversion_factor numeric DEFAULT 1.0', 'base_quantity numeric', 'unit_name text', 'unit_quantity numeric', 'batch_id text', 'expiry_date date'],
  shop_policies: ['allow_expired_sale boolean DEFAULT false', 'allow_expired_sale_override boolean DEFAULT true', 'expiry_alert_days integer DEFAULT 7'],
  inventory_batches: ['quantity numeric DEFAULT 0'],
  khata_ledger: ['updated_at timestamp without time zone DEFAULT now()'],
};
export const CLOUD_ONLY_TABLES = ['customer_favorites', 'khata_customers', 'khata_transactions', 'demand_notes', 'procurement_invoice_scans', 'shop_product_batches', 'shop_product_units'];
export const CLOUD_ONLY_MIGRATIONS = ['027-easykhata-module.sql', '028-khata-ledger.sql', '029-demand-notes.sql', '030-fix-demand-notes-types.sql', '031-inventory-batches.sql', '037-flexible-units.sql', '037-flexible-units-v2.sql', '038-expiry-batch-inventory.sql', '041-procurement-invoice-scan.sql', '042-drop-procurement-invoice-scan.sql', '043-procurement-invoice-scan.sql', '087-customer-favorites.sql'];

export const adminUrl = (url: string): string => { const u = new URL(url); u.pathname = '/postgres'; return u.toString(); };
export const dbUrl = (url: string, name: string): string => { const u = new URL(url); u.pathname = `/${name}`; return u.toString(); };

/** Create `name` from the template database `templateName` and reshape it like Cloud production. Returns its connection string. */
export async function createCloudLineageDb(baseUrl: string, templateName: string, name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: adminUrl(baseUrl) });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${templateName}"`);
    await admin.query(`ALTER DATABASE "${name}" SET TimeZone = 'UTC'`);
  } finally {
    await admin.end();
  }
  const url = dbUrl(baseUrl, name);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const col of STANDALONE_ONLY_COLUMNS) {
      const [t, k] = col.split('.');
      await c.query(`ALTER TABLE "${t}" DROP COLUMN IF EXISTS "${k}" CASCADE`);
    }
    for (const t of STANDALONE_ONLY_TABLES) await c.query(`DROP TABLE IF EXISTS "${t}" CASCADE`);
    for (const [t, cols] of Object.entries(CLOUD_ONLY_COLUMNS)) for (const col of cols) await c.query(`ALTER TABLE "${t}" ADD COLUMN ${col}`);
    for (const t of CLOUD_ONLY_TABLES) await c.query(`CREATE TABLE "${t}" (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, tenant_id text NOT NULL, created_at timestamp without time zone DEFAULT now())`);
    await c.query(`DELETE FROM schema_migrations WHERE name::text ~ '^(09[2-9]|1[0-9][0-9])'`);
    for (const m of CLOUD_ONLY_MIGRATIONS) await c.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [m]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
  return url;
}

export async function dropDb(baseUrl: string, name: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl(baseUrl) });
  await admin.connect();
  try { await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } finally { await admin.end(); }
}
