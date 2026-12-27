import 'dotenv/config';
import { createApp, getCorsOrigins } from './app.js';
import { ensureStorageTimezone, getDatabaseService, resetStorageTimezone } from '../services/databaseService.js';
import { startReportExportWorker } from '../services/reporting/reportExportWorker.js';
import { runMigrations } from '../scripts/run-migrations.js';
import { getMobileOrderService } from '../services/mobileOrderService.js';
import { EDITION, MODE, IS_STANDALONE, hasFeature, resolveBindHost, isRemoteDatabaseUrl } from '../config/edition.js';
import { getBackupService } from '../services/backupService.js';
import { startBackupScheduler } from '../services/backup/scheduler.js';
import { restoreIncomplete } from '../services/backupService.js';
import { prepareDatabase } from '../services/startupGate.js';

const PORT = parseInt(process.env.PORT || '3001', 10);
const HOST = resolveBindHost();

if (IS_STANDALONE && isRemoteDatabaseUrl(process.env.DATABASE_URL)) {
  console.error('❌ Offline edition refuses to start against a cloud database. Set DATABASE_URL to a local PostgreSQL instance.');
  process.exit(1);
}

import {installed} from '../hybrid/runtime.js';

// Start server
async function start() {
  try {
    console.log('🚀 Starting MyShop API Server...');
    console.log(`📦 Environment: ${process.env.NODE_ENV || 'development'} · edition: ${EDITION} · mode: ${MODE}`);

    // WP-12: the database PC takes a verified backup BEFORE an upgraded app changes the database. If that backup
    // fails, the database is not touched and the service stops (the desktop app shows why).
    const lastRun = (process.env.MYSHOP_LAST_RUN_VERSION || '').trim();
    const thisVersion = (process.env.MYSHOP_APP_VERSION || '').trim();
    // uat.31 R-6: never on half-restored data (a locked shop).
    if (IS_STANDALONE && MODE !== 'network-terminal' && lastRun && thisVersion && lastRun !== thisVersion && !restoreIncomplete()) {
      try {
        const provisioned = (await getDatabaseService().query("SELECT 1 FROM information_schema.tables WHERE table_name = 'tenants'")).length > 0;
        if (provisioned) {
          const b = await getBackupService().createBackup('pre-upgrade');
          console.log(`🛟 Pre-upgrade backup ${lastRun} → ${thisVersion}: ${b.filename}`);
        }
      } catch (e) {
        console.error(`❌ Pre-upgrade backup failed (${lastRun} → ${thisVersion}); the database was not changed:`, e instanceof Error ? e.message : e);
        process.exit(3);
      }
    }

    let locked = false;
    if (IS_STANDALONE) {
      // uat.31 R-6: after an incomplete or interrupted restore the server starts locked instead of failing (startupGate.ts).
      ({ locked } = await prepareDatabase({
        runMigrations,
        afterMigrations: async () => {
          resetStorageTimezone();
          await ensureStorageTimezone();
          // Full Shop Restore: an interrupted restore is finished or undone (by its commit marker) before the shop is served.
          if (MODE !== 'network-terminal') {
            const { getFullBackupService } = await import('../services/backup/full/fullBackupService.js');
            await getFullBackupService().recoverAtStartup();
          }
        },
      }));
    } else {
      const [check] = await getDatabaseService().query(
        "SELECT ready AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT has_schema_privilege(current_user,'public','CREATE') AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid) AS ready, current_user AS runtime FROM public.cloud_schema_ready CROSS JOIN pg_roles r WHERE r.rolname=current_user"
      );
      if (check?.runtime !== 'myshop_api' || !check.ready) throw new Error('Cloud schema or runtime role mismatch');
    }
    if (!IS_STANDALONE) {
      resetStorageTimezone();
      await ensureStorageTimezone();
    }
    void locked;

    if (!await getDatabaseService().healthCheck()) throw new Error('Database health check failed');

    const hybrid=IS_STANDALONE?installed():undefined;
    const app=createApp(hybrid?.publication,hybrid?.orders);
    if(hybrid){
      const stop=new AbortController();
      const running=hybrid.supervise(stop.signal);
      const shutdown=()=>{stop.abort();void running.finally(()=>hybrid.close()).finally(()=>process.exit(0))};
      process.once('SIGTERM',shutdown);
      process.once('SIGINT',shutdown);
    }
    app.listen(PORT, HOST, () => {
      console.log(`✅ MyShop API running at http://${HOST}:${PORT}`);
      console.log(`📡 CORS origins: ${getCorsOrigins().join(', ')}`);
    });

    startReportExportWorker();

    // WP-12: automatic backups where the shop's database lives (never on a counter, never in Cloud).
    if (IS_STANDALONE && MODE !== 'network-terminal' && hasFeature('backupRestore')) startBackupScheduler();

    // Release quantity_reserved on stale Pending mobile orders (TTL in mobile_ordering_settings).
    if (hasFeature('mobileOrders') && process.env.DISABLE_MOBILE_PENDING_RESERVATION_SWEEP !== 'true') {
      const sweepMs = parseInt(process.env.MOBILE_PENDING_RESERVATION_SWEEP_MS || '', 10);
      const intervalMs = Number.isFinite(sweepMs) && sweepMs >= 60_000 ? sweepMs : 5 * 60_000;
      const runSweep = () => {
        if (restoreIncomplete()) return; // uat.31: nothing is written while the shop is locked
        getMobileOrderService()
          .expireStalePendingReservations()
          .then((r) => {
            if (r.cancelled > 0) {
              console.log(`[mobile] Auto-cancelled ${r.cancelled} stale pending order(s); inventory reservations released.`);
            }
          })
          .catch((e) => console.error('[mobile] Pending reservation sweep failed:', e));
      };
      setTimeout(runSweep, 15_000);
      setInterval(runSweep, intervalMs);
    }
  } catch (error) {
    console.error('❌ Critical failure during startup:', error);
    process.exit(1);
  }
}

start();
