/**
 * The destination of a Full Shop Restore.
 *
 * A Full Shop Restore REPLACES the business state of the shop it runs in with the backup (owner decision after the first packaged UAT): a
 * destination that already holds products, stock, customers or sales is not refused, it is shown as "current data that will be replaced"
 * and the owner confirms it. There is no merge. What this module still refuses is only what makes a replacement meaningless or unsafe: no
 * shop yet, several shops in one database, a database older than the schema the restore knows.
 *
 * A freshly set-up Standalone shop holds (measured with scripts/full-backup/seed-footprint.ts): one tenant, its owner, the seeded chart of
 * accounts (104), one branch, one store, one terminal, the three settings rows and (since 1.2.16) the standard cash account. Those, and nothing else, are what "no business data" means.
 */
import fs from 'node:fs';
import path from 'node:path';
import { OWNERSHIP, restorableTables, tableGraph } from './ownership.js';
import type { Finding } from './exporter.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;

/** Carried tables that may hold rows in a seed-only destination, and how many. `null` = any number (the chart of accounts, the audit trail). */
export const SEED_ALLOWANCE: Record<string, number | null> = {
  tenants: 1, users: 1, shop_branches: 1, shop_warehouses: 1, shop_terminals: 1, shop_settings: 1, pos_settings: 1, pos_receipt_settings: 1, accounts: null, audit_log: null,
  // UAT25 MD-04: first-run setup also creates the standard zero-balance Main Cash Account.
  shop_bank_accounts: 1,
};
/** Carried tables whose destination rows are KEPT by a restore (the setup owner, the active terminal, the audit trail); the rest are replaced. */
export const KEPT_AT_RESTORE = new Set(['tenants', 'users', 'shop_terminals', 'audit_log']);
/** Single-row settings tables: the source's row replaces the seed row; with no source row the seed row stays. */
export const SETTINGS_TABLES = ['shop_settings', 'pos_settings', 'pos_receipt_settings'];
export const UPLOAD_DIRS = ['product', 'category', 'expense'];
/**
 * Tenant tables a backup does not carry that point at carried rows with NO ACTION (they would block the replacement): Cloud mobile-ordering and
 * voice-order records. Their rows only make sense next to the business data being replaced, so they are removed first (children before parents).
 * A test checks the live schema, so a new such table cannot be forgotten.
 */
export const PURGE_BEFORE_REPLACE = ['mobile_order_items', 'mobile_order_status_history', 'mobile_orders', 'voice_order_status_history', 'voice_orders'];

export interface DestinationFacts {
  tenantId: string;
  tenantName: string;
  slug: string | null;
  owner: { id: string; username: string; name: string; email: string | null };
  seed: { terminalId: string | null; terminalCode: string | null; branchId: string | null; warehouseId: string | null; printerName: string | null; settingsRows: Record<string, number> };
  /** Every account of this shop: they all stay (local sign-in is never replaced); restored users are added beside them. */
  users: { id: string; username: string; name: string; role: string | null; active: boolean }[];
  /** The terminals now present stay active; the branches are replaced by the backup's. */
  terminals: { id: string; code: string }[];
  branchIds: string[];
  /** The shop holds business data beyond a fresh set-up, so a restore REPLACES it. */
  hasBusinessData: boolean;
  replaceRows: { table: string; count: number }[];
  previousRestores: number;
  schemaLevel: number;
  storageZone: string;
  storageZoneRecorded: boolean;
  businessZone: string;
  counts: Record<string, number>;
  uploadFiles: number;
}

export interface DestinationInspection { facts: DestinationFacts | null; blocks: Finding[]; /** No business data beyond the fresh set-up. */ seedOnly: boolean }

const tenantCount = async (q: Q, table: string, tenantId: string): Promise<number> => {
  const g = tableGraph(table);
  if (table === 'tenants') return Number((await q(`SELECT COUNT(*)::int AS n FROM tenants WHERE id = $1`, [tenantId]))[0].n);
  if (g.link === 'tenant') return Number((await q(`SELECT COUNT(*)::int AS n FROM "${table}" WHERE tenant_id = $1`, [tenantId]))[0].n);
  const viaUser = g.parents.find((p) => p.table === 'users');
  if (viaUser) return Number((await q(`SELECT COUNT(*)::int AS n FROM "${table}" WHERE "${viaUser.col}" IN (SELECT id FROM users WHERE tenant_id = $1)`, [tenantId]))[0].n);
  return 0;
};

export function countUploadFiles(uploadsRoot: string): number {
  let n = 0;
  for (const d of UPLOAD_DIRS) {
    const dir = path.join(uploadsRoot, d);
    if (!fs.existsSync(dir)) continue;
    const walk = (p: string) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) e.isDirectory() ? walk(path.join(p, e.name)) : (n += 1); };
    walk(dir);
  }
  return n;
}

/** `uploadsRoot` null: the pictures folder is not inspected (activation re-checks inside its transaction after it placed its own files). */
export async function inspectDestination(q: Q, uploadsRoot: string | null): Promise<DestinationInspection> {
  const blocks: Finding[] = [];
  const block = (code: string, message: string, extra: Partial<Finding> = {}) => blocks.push({ severity: 'block', code, message, ...extra });
  const tenants = await q(`SELECT id, name, slug, timezone FROM tenants ORDER BY created_at`);
  if (tenants.length === 0) { block('DESTINATION_NOT_SET_UP', 'This MyShop has no shop yet. Finish the first-run set-up (shop and owner) before restoring a backup.'); return { facts: null, blocks, seedOnly: false }; }
  if (tenants.length > 1) { block('DESTINATION_HAS_SEVERAL_SHOPS', `This database holds ${tenants.length} shops. A Full Shop Restore needs a database with exactly one, freshly set-up shop.`); return { facts: null, blocks, seedOnly: false }; }
  const t = tenants[0];
  const tenantId = String(t.id);

  const level = Number((await q(`SELECT COALESCE(MAX(NULLIF(regexp_replace(name, '^([0-9]+).*$', '\\1'), name)::int), 0) AS lvl FROM schema_migrations`))[0].lvl);
  const rec = await q(`SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`).catch(() => []);
  const zone = rec[0]?.value ?? (await q(`SELECT current_setting('TimeZone') AS z`))[0].z;

  const counts: Record<string, number> = {};
  for (const table of restorableTables()) counts[table] = await tenantCount(q, table, tenantId);
  const replaceRows: { table: string; count: number }[] = [];
  for (const table of restorableTables()) {
    if (KEPT_AT_RESTORE.has(table)) continue; // local accounts, terminals and the audit trail stay; only what an earlier restore brought in as HISTORY is replaced (below)
    const allowed = table in SEED_ALLOWANCE ? SEED_ALLOWANCE[table] : 0;
    if (allowed !== null && counts[table] > allowed) replaceRows.push({ table, count: counts[table] });
  }
  for (const [table, label] of [['users', 'users'], ['shop_terminals', 'shop_terminals']] as const) {
    const n = Number((await q(`SELECT COUNT(*)::int AS n FROM "${table}" WHERE tenant_id = $1 AND restored_historical`, [tenantId]))[0].n);
    if (n > 0) replaceRows.push({ table: `${label} (history of an earlier restore)`, count: n });
  }
  const rr = await q(`SELECT COUNT(*)::int AS n FROM restore_records WHERE tenant_id = $1`, [tenantId]);
  const uploadFiles = uploadsRoot ? countUploadFiles(uploadsRoot) : 0;
  const hasBusinessData = replaceRows.length > 0 || uploadFiles > 0;
  if (level < OWNERSHIP.schemaLevel) block('DESTINATION_SCHEMA_TOO_OLD', `This MyShop's database is at migration ${level}; the restore needs ${OWNERSHIP.schemaLevel}. Update MyShop first.`);

  // the accounts of THIS shop: what an earlier restore brought in as history is replaced like the rest of the business data
  const users = await q(`SELECT id, username, name, email, role, is_active FROM users WHERE tenant_id = $1 AND NOT restored_historical ORDER BY created_at, id`, [tenantId]);
  const owner = users.find((u) => u.role === 'admin' && u.is_active) ?? users[0];
  if (!owner) { block('DESTINATION_NOT_SET_UP', 'The shop has no owner account.'); return { facts: null, blocks, seedOnly: false }; }
  const terminals = await q(`SELECT id, code FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY created_at, id`, [tenantId]);
  const terminal = terminals[0];
  const branches = await q(`SELECT id FROM shop_branches WHERE tenant_id = $1 ORDER BY created_at, id`, [tenantId]);
  const branch = branches[0];
  const wh = (await q(`SELECT id FROM shop_warehouses WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantId]))[0];
  const printer = (await q(`SELECT default_printer_name FROM pos_settings WHERE tenant_id = $1 LIMIT 1`, [tenantId]))[0];

  return {
    facts: {
      tenantId, tenantName: String(t.name), slug: t.slug ?? null,
      owner: { id: String(owner.id), username: String(owner.username), name: String(owner.name), email: owner.email ?? null },
      seed: { terminalId: terminal?.id ?? null, terminalCode: terminal?.code ?? null, branchId: branch?.id ?? null, warehouseId: wh?.id ?? null, printerName: printer?.default_printer_name ?? null, settingsRows: Object.fromEntries(SETTINGS_TABLES.map((s) => [s, counts[s]])) },
      users: users.map((u) => ({ id: String(u.id), username: String(u.username), name: String(u.name ?? ''), role: u.role ?? null, active: !!u.is_active })),
      terminals: terminals.map((x) => ({ id: String(x.id), code: String(x.code) })),
      branchIds: branches.map((b) => String(b.id)),
      hasBusinessData, replaceRows, previousRestores: Number(rr[0].n),
      schemaLevel: level, storageZone: String(zone), storageZoneRecorded: rec.length > 0, businessZone: String(t.timezone ?? 'Asia/Karachi'), counts, uploadFiles,
    },
    blocks,
    seedOnly: !hasBusinessData,
  };
}
