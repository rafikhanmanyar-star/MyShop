/**
 * Test support for the Full Shop Restore tests (services/backup/full/test/seededTemplate.ts), restored in UAT26:
 * the file was referenced but never committed, so 34 restore tests could not run.
 *
 * Runs the REAL first-run setup of a Standalone shop against DATABASE_URL (an already migrated, disposable test
 * database) and prints the rows it leaves behind, per table. The owner is `owner` / `owner-pass-123`, the
 * synthetic credentials the restore tests sign in with. Never point this at a real shop database.
 */
import { getDatabaseService } from '../../services/databaseService.js';
import { getSetupService } from '../../services/setupService.js';

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('DATABASE_URL must point at a disposable PostgreSQL test database.');
  const setup = getSetupService();
  if (await setup.isProvisioned()) throw new Error('This database already holds a shop; seed-footprint only runs on an empty, migrated database.');
  const result = await setup.initialize({
    shop: { name: 'Seed Shop', currency: 'PKR', timezone: 'Asia/Karachi' },
    admin: { name: 'Shop Owner', username: 'owner', password: 'owner-pass-123' },
  });
  const db = getDatabaseService();
  const tables = await db.query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' ORDER BY c.table_name`);
  const footprint: Record<string, number> = {};
  for (const { table_name } of tables) {
    const [row] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table_name}" WHERE tenant_id = $1`, [result.tenantId]);
    if (row && Number(row.n) > 0) footprint[table_name] = Number(row.n);
  }
  console.log(JSON.stringify({ tenantId: result.tenantId, footprint }, null, 2));
}

main().then(() => process.exit(0), (err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
