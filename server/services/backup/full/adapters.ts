/**
 * Schema-version adapters (decision D8). A backup is exported from a source schema and restored into a (newer) Standalone schema
 * without ever running the source's migrations. An adapter names exactly which source schemas it understands and what it does
 * with every difference. Anything outside the adapter's allow-list fails in the Preview, before any write:
 *   - a source column the adapter does not know          → BLOCK (the source changed after the adapter was written)
 *   - a source-only column that holds data               → BLOCK ("data the Standalone schema cannot hold")
 *   - a source level newer or older than the adapter's   → BLOCK (never "best effort")
 *
 * `cloud-lineage@1` understands the Cloud database at migration level 91 (the lineage that forked from the Standalone one).
 */
import { OWNERSHIP, isRestorable } from './ownership.js';

export interface SourceOnlyColumn {
  table: string;
  column: string;
  /** `default`: every row must hold the column's own default (nothing to lose). `technical`: a bookkeeping timestamp with no
   *  Standalone equivalent; dropped and DISCLOSED (never silent). */
  proof: 'default' | 'technical';
  reason?: string;
}

export interface SourceOnlyTable {
  name: string;
  /** `empty`: the shop must have no rows there. `exclude`: a Cloud-only feature table, counted and not carried. */
  handling: 'empty' | 'exclude';
  reason: string;
}

export interface Adapter {
  id: string;
  version: number;
  lineage: 'cloud' | 'standalone';
  minLevel: number;
  maxLevel: number;
  sourceOnlyColumns: SourceOnlyColumn[];
  sourceOnlyTables: SourceOnlyTable[];
}

const D = (table: string, column: string): SourceOnlyColumn => ({ table, column, proof: 'default' });

export const CLOUD_LINEAGE_91: Adapter = {
  id: 'cloud-lineage',
  version: 1,
  lineage: 'cloud',
  minLevel: 91,
  maxLevel: 91,
  sourceOnlyColumns: [
    // flexible units (migrations 037/037-v2): the shop must not use them
    D('shop_products', 'secondary_unit_name'), D('shop_products', 'secondary_unit_factor'), D('shop_products', 'allow_amount_sales'),
    D('shop_sale_items', 'sale_unit_id'), D('shop_sale_items', 'sale_unit_name'), D('shop_sale_items', 'sale_conversion_factor'),
    D('shop_sale_items', 'base_quantity'), D('shop_sale_items', 'is_amount_based'), D('shop_sale_items', 'sale_amount'),
    D('shop_sale_items', 'unit_name'), D('shop_sale_items', 'unit_quantity'),
    D('shop_inventory_movements', 'unit_id'), D('shop_inventory_movements', 'conversion_factor'), D('shop_inventory_movements', 'base_quantity'),
    D('shop_inventory_movements', 'unit_name'), D('shop_inventory_movements', 'unit_quantity'),
    // expiry batches (038)
    D('shop_products', 'is_perishable'), D('shop_products', 'default_shelf_life_days'),
    D('shop_inventory_movements', 'batch_id'), D('shop_inventory_movements', 'expiry_date'),
    D('shop_policies', 'allow_expired_sale'), D('shop_policies', 'allow_expired_sale_override'), D('shop_policies', 'expiry_alert_days'),
    // legacy batch quantity (031): the Standalone schema keeps quantity_received / quantity_remaining only
    D('inventory_batches', 'quantity'),
    // a bookkeeping time with no Standalone column
    { table: 'khata_ledger', column: 'updated_at', proof: 'technical', reason: 'record-maintenance time; the Standalone khata_ledger has no updated_at (created_at, the entry time, is carried)' },
  ],
  sourceOnlyTables: [
    { name: 'customer_favorites', handling: 'exclude', reason: 'mobile-app favourites (Cloud-only feature)' },
    { name: 'khata_customers', handling: 'empty', reason: 'legacy easykhata module (027/028); the shop must not use it' },
    { name: 'khata_transactions', handling: 'empty', reason: 'legacy easykhata module (027/028); the shop must not use it' },
    { name: 'demand_notes', handling: 'empty', reason: 'demand notes (029/030); the shop must not use them' },
    { name: 'procurement_invoice_scans', handling: 'empty', reason: 'invoice scans (041-043); the shop must not use them' },
    { name: 'shop_product_batches', handling: 'empty', reason: 'expiry batches (038); the shop must not use them' },
    { name: 'shop_product_units', handling: 'empty', reason: 'flexible units (037); the shop must not use them' },
  ],
};

/** A Standalone-lineage source at the schema the reader knows (same columns, nothing to adapt). */
export const STANDALONE_IDENTITY: Adapter = {
  id: 'standalone-lineage',
  version: 1,
  lineage: 'standalone',
  minLevel: OWNERSHIP.schemaLevel,
  maxLevel: OWNERSHIP.schemaLevel,
  sourceOnlyColumns: [],
  sourceOnlyTables: [],
};

export const ADAPTERS: Adapter[] = [CLOUD_LINEAGE_91, STANDALONE_IDENTITY];

export interface AdapterChoice { adapter: Adapter | null; reason?: string }

export function selectAdapter(lineage: 'cloud' | 'standalone', level: number): AdapterChoice {
  const same = ADAPTERS.filter((a) => a.lineage === lineage);
  if (!same.length) return { adapter: null, reason: `no adapter for the ${lineage} lineage` };
  const hit = same.find((a) => level >= a.minLevel && level <= a.maxLevel);
  if (hit) return { adapter: hit };
  const newest = Math.max(...same.map((a) => a.maxLevel));
  const oldest = Math.min(...same.map((a) => a.minLevel));
  return level > newest
    ? { adapter: null, reason: `the source schema (migration ${level}) is newer than this MyShop understands (up to ${newest}); update MyShop first` }
    : { adapter: null, reason: `the source schema (migration ${level}) is older than this MyShop understands (from ${oldest})` };
}

/**
 * A guard for a "default" source-only column: the SQL that counts the shop's rows holding anything other than the column's own
 * default. The default expression comes from the source catalogue; a volatile default (now(), random()) cannot be a proof.
 */
export function defaultGuardSql(table: string, column: string, defaultExpr: string | null): { sql: string } | { error: string } {
  const t = `"${table.replace(/"/g, '""')}"`;
  const c = `"${column.replace(/"/g, '""')}"`;
  if (defaultExpr == null) return { sql: `SELECT COUNT(*)::int AS n FROM ${t} WHERE tenant_id = $1 AND ${c} IS NOT NULL` };
  if (/\b(now|random|clock_timestamp|statement_timestamp|current_timestamp|nextval|uuid_generate|gen_random)/i.test(defaultExpr)) return { error: `the default of ${table}.${column} is volatile (${defaultExpr}), so it cannot prove "unused"` };
  if (!/^[\w\s.:'"+\-*/(),]+$/.test(defaultExpr)) return { error: `the default of ${table}.${column} is not a simple constant` };
  return { sql: `SELECT COUNT(*)::int AS n FROM ${t} WHERE tenant_id = $1 AND ${c} IS DISTINCT FROM (${defaultExpr})` };
}

export const isCarriedTable = isRestorable;
