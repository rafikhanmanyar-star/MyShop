import fs from 'node:fs';
import path from 'path';
import { getDatabaseService } from '../databaseService.js';
import { runWithTenantContext } from '../tenantContext.js';
import { runReportDataQuery, resultToCsv } from './reportQueryRunner.js';

export type ExportJobPayload = {
  reportCategory: string;
  reportSlug: string;
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
  format: 'csv' | 'xlsx' | 'pdf';
};

function uploadsRoot(): string {
  return path.resolve(process.cwd(), 'uploads');
}

async function processJobRow(row: any): Promise<void> {
  const db = getDatabaseService();
  const jobId = row.id as string;
  const tenantId = row.tenant_id as string;
  const userId = row.user_id as string;
  async function fail(message: string) {
    await db.execute(
      `UPDATE report_exports SET status = 'failed', error_message = $2, completed_at = NOW()
       WHERE id = $1 AND tenant_id = $3`,
      [jobId, message, tenantId]
    );
  }

  let payload: ExportJobPayload;
  try {
    // PostgreSQL decodes jsonb, SQLite returns its serialized form.
    payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  } catch {
    return fail('Invalid job payload');
  }
  if (!payload || payload.format !== 'csv' || row.format !== 'csv') {
    return fail('Async worker currently supports CSV only. Use client-side export for PDF/XLSX.');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(tenantId) || !/^[A-Za-z0-9_-]+$/.test(jobId)) {
    return fail('Invalid export path');
  }

  await runWithTenantContext({ tenantId, userId }, async () => {
    try {
      const result = await runReportDataQuery(payload.reportCategory, payload.reportSlug, {
        tenantId,
        dateFrom: payload.dateFrom,
        dateTo: payload.dateTo,
        branchId: payload.branchId ?? null,
        limit: 200_000,
        offset: 0,
      });
      const csv = resultToCsv(result);
      const dir = path.join(uploadsRoot(), 'exports', tenantId);
      fs.mkdirSync(dir, { recursive: true });
      const rel = path.join('exports', tenantId, `${jobId}.csv`).replace(/\\/g, '/');
      const abs = path.join(uploadsRoot(), rel);
      fs.writeFileSync(abs, csv, 'utf8');
      await db.execute(
        `UPDATE report_exports SET status = 'completed', file_path = $2, completed_at = NOW(), error_message = NULL
         WHERE id = $1 AND tenant_id = $3`,
        [jobId, rel, tenantId]
      );
    } catch (e: any) {
      const msg = (e?.message || String(e)).slice(0, 2000);
      await fail(msg);
    }
  });
}

let lastShop: string | undefined;

export async function processOneReportExportJob(): Promise<boolean> {
  const db = getDatabaseService();
  // Only the tenant directory is global. Rotate the starting shop to avoid starvation.
  const shops = await db.query<{ id: string }>('SELECT id FROM tenants ORDER BY id');
  const start = shops.findIndex((shop) => shop.id === lastShop) + 1;
  for (let i = 0; i < shops.length; i++) {
    const tenantId = shops[(start + i) % shops.length].id;
    if (!tenantId) continue;
    const processed = await runWithTenantContext({ tenantId }, async () => {
      // Concurrent workers can only render a job they actually claimed.
      const [row] = await db.query(
        `UPDATE report_exports SET status = 'processing'
         WHERE tenant_id = $1 AND status = 'pending' AND id = (
           SELECT id FROM report_exports WHERE tenant_id = $1 AND status = 'pending'
           ORDER BY created_at, id LIMIT 1
         ) RETURNING id, tenant_id, user_id, payload, format`,
        [tenantId]
      );
      if (!row) return false;
      if (row.tenant_id !== tenantId) throw new Error('Export tenant mismatch');
      lastShop = tenantId;
      await processJobRow(row);
      return true;
    });
    if (processed) return true;
  }
  return false;
}

export function startReportExportWorker(): void {
  if (process.env.DISABLE_REPORT_EXPORT_WORKER === 'true') {
    console.log('⏭️ Report export worker disabled (DISABLE_REPORT_EXPORT_WORKER=true)');
    return;
  }
  const ms = parseInt(process.env.REPORT_EXPORT_WORKER_MS || '4000', 10);
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await processOneReportExportJob();
    } catch (e) {
      console.error('[report-export-worker]', e);
    } finally {
      busy = false;
    }
  };
  setTimeout(tick, 2000);
  setInterval(tick, Number.isFinite(ms) && ms >= 1000 ? ms : 4000);
  console.log(`🧵 Report export worker started (poll every ${Number.isFinite(ms) && ms >= 1000 ? ms : 4000}ms)`);
}
