/**
 * Builds the ownership graph (`data/ownership.json`) from a live, migrated Standalone schema and the classification.
 * The checked-in JSON is what the exporter and the restore trust; a drift test regenerates it from a migrated database and
 * requires it to be identical, so a new table, column or relationship can never go unreviewed.
 */
import { CLASSIFICATION, type TableClass } from './classification.js';

type Q = (sql: string, params?: any[]) => Promise<any[]>;

export interface ColumnInfo { name: string; type: string; nullable: boolean; default: string | null; precision: number | null; scale: number | null; maxLength: number | null }
export interface ParentEdge { col: string; table: string; refCol: string }
export type Link = 'root' | 'tenant' | 'indirect' | 'global';

export interface TableGraph {
  class: TableClass;
  domain: string;
  link: Link;
  pk: string[];
  columns: ColumnInfo[];
  /** Every foreign key except `tenant_id → tenants` (and the tenant half of the composite reversal keys). */
  parents: ParentEdge[];
  /** Columns named *_id that carry no foreign key (polymorphic or historical references the database does not enforce). */
  softRefs: string[];
}

export interface OwnershipGraph {
  schemaLevel: number;
  tables: Record<string, TableGraph>;
  /** Restorable tables (EXACT, TRANSFORM) in dependency order; self references are resolved inside a table. */
  order: string[];
}

export async function buildOwnershipGraph(q: Q): Promise<OwnershipGraph> {
  const tables: { table_name: string }[] = await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  const cols: any[] = await q(`SELECT table_name, column_name, data_type, is_nullable, column_default, numeric_precision, numeric_scale, character_maximum_length FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`);
  const pks: any[] = await q(
    `SELECT c.relname AS t, a.attname AS col FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey) WHERE i.indisprimary AND n.nspname = 'public' ORDER BY c.relname, array_position(i.indkey::int[], a.attnum::int)`
  );
  const fks: any[] = await q(
    `SELECT cl.relname AS t, a.attname AS col, rcl.relname AS rt, ra.attname AS rcol
       FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_class rcl ON rcl.oid = k.confrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
       JOIN LATERAL unnest(k.conkey, k.confkey) AS u(ck, fk) ON TRUE
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.ck JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = u.fk
      WHERE k.contype = 'f' AND n.nspname = 'public' ORDER BY cl.relname, a.attname, rcl.relname, ra.attname`
  );
  const level: any[] = await q(`SELECT COALESCE(MAX(NULLIF(regexp_replace(name, '^([0-9]+).*$', '\\1'), name)::int), 0) AS lvl FROM schema_migrations`);

  const names = tables.map((t) => t.table_name);
  const missing = names.filter((n) => !CLASSIFICATION[n]);
  const extra = Object.keys(CLASSIFICATION).filter((n) => !names.includes(n));
  if (missing.length || extra.length) throw new Error(`classification drift: not classified [${missing.join(', ')}]; classified but absent [${extra.join(', ')}]`);

  const out: Record<string, TableGraph> = {};
  for (const n of names) {
    const [klass, domain] = CLASSIFICATION[n];
    const tcols = cols.filter((c) => c.table_name === n).map((c) => ({ name: c.column_name as string, type: c.data_type as string, nullable: c.is_nullable === 'YES', default: (c.column_default as string | null) ?? null, precision: c.numeric_precision == null ? null : Number(c.numeric_precision), scale: c.numeric_scale == null ? null : Number(c.numeric_scale), maxLength: c.character_maximum_length == null ? null : Number(c.character_maximum_length) }));
    const hasTenant = tcols.some((c) => c.name === 'tenant_id');
    const parents: ParentEdge[] = [];
    const seen = new Set<string>();
    for (const f of fks.filter((x) => x.t === n)) {
      if (f.rt === 'tenants' || f.col === 'tenant_id') continue; // the tenant link itself, and the tenant half of (tenant_id, id) keys
      const key = `${f.col}>${f.rt}.${f.rcol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      parents.push({ col: f.col, table: f.rt, refCol: f.rcol });
    }
    const link: Link = n === 'tenants' ? 'root' : klass === 'GLOBAL' ? 'global' : hasTenant ? 'tenant' : parents.length ? 'indirect' : 'global';
    const pk = pks.filter((p) => p.t === n).map((p) => p.col as string);
    const fkCols = new Set(parents.map((p) => p.col));
    const softRefs = tcols.map((c) => c.name).filter((c) => /_id$/.test(c) && c !== 'tenant_id' && !pk.includes(c) && !fkCols.has(c));
    out[n] = { class: klass, domain, link, pk, columns: tcols, parents, softRefs };
  }

  // dependency order over the restorable set; self edges ignored
  const restorable = names.filter((n) => out[n].class === 'EXACT' || out[n].class === 'TRANSFORM');
  const set = new Set(restorable);
  const done = new Set<string>();
  const order: string[] = [];
  let left = [...restorable].sort();
  while (left.length) {
    const ready = left.filter((n) => out[n].parents.every((p) => p.table === n || !set.has(p.table) || done.has(p.table)));
    if (!ready.length) throw new Error(`dependency cycle among: ${left.join(', ')}`);
    for (const n of ready) { order.push(n); done.add(n); }
    left = left.filter((n) => !done.has(n));
  }
  return { schemaLevel: Number(level[0]?.lvl ?? 0), tables: out, order };
}
