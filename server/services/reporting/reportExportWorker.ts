import {reportAccess,scopedExport} from './reportAccess.js';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'path';
import { getDatabaseService } from '../databaseService.js';
import { runWithTenantContext } from '../tenantContext.js';
import { reportSnapshot, resultToCsv } from './reportQueryRunner.js';

export type ExportJobPayload = {
  reportCategory: string;
  reportSlug: string;
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
  reportWarehouse?:string|null;
  hybridBuyer?: boolean;
  format: 'csv' | 'xlsx' | 'pdf';
};

function uploadsRoot(): string {
  return path.resolve(process.cwd(), 'uploads');
}

async function processJobRow(row: any, db: Pick<ReturnType<typeof getDatabaseService>,'execute'>): Promise<void> {
  const jobId = row.id as string;
  const tenantId = row.tenant_id as string;
  const userId = row.user_id as string;
  async function fail(message: string) {
    await db.execute(
      `UPDATE report_exports SET status = 'failed', file_path=NULL, error_message = $2, completed_at = NOW()
       WHERE id = $1 AND tenant_id = $3`,
      [jobId, message, tenantId]
    );
  }

  let payload: ExportJobPayload;
  try {
    // PostgreSQL returns the jsonb column as an object; SQLite (development) as text.
    payload = (typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : row.payload ?? {}) as ExportJobPayload;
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
    let temp:string|undefined;
    let published:string|undefined;
    try {
      // Only the holder of the row lock may clean unpublished files for this job.
      const dir=path.join(uploadsRoot(),'exports',tenantId);
      fs.mkdirSync(dir,{recursive:true});
      const base=jobId+'.csv';
      for(const name of fs.readdirSync(dir)){
        if(name===base || (name.startsWith(base+'.') && /^[0-9a-f-]{36}\.tmp$/.test(name.slice(base.length+1))))
          fs.unlinkSync(path.join(dir,name));
      }
      const access=await reportAccess(tenantId,userId);
      if(!access||!scopedExport(payload,access))return fail('Report access has changed.');
      const result = await reportSnapshot(payload.reportCategory, payload.reportSlug, {
        tenantId,
        dateFrom: payload.dateFrom,
        dateTo: payload.dateTo,
        branchId: payload.branchId ?? null,
        reportWarehouse:payload.reportWarehouse??null,
        hybridBuyer: payload.hybridBuyer === true,
        limit: 500, offset:0,
      });
      const csv = resultToCsv(result);
      const latest=await reportAccess(tenantId,userId);
      if(!latest||!scopedExport(payload,latest))return fail('Report access has changed.');
      const rel = path.join('exports', tenantId, `${jobId}.csv`).replace(/\\/g, '/');
      const abs = path.join(uploadsRoot(), rel);
      temp=abs+'.'+randomUUID()+'.tmp';
      fs.writeFileSync(temp,csv,{encoding:'utf8',flag:'wx',mode:0o600});
      fs.renameSync(temp,abs);
      published=abs;
      await db.execute(
        `UPDATE report_exports SET status = 'completed', file_path = $2, completed_at = NOW(), error_message = NULL
         WHERE id = $1 AND tenant_id = $3`,
        [jobId, rel, tenantId]
      );
    } catch (e: any) {
      if(temp)fs.rmSync(temp,{force:true});
      if(published)fs.rmSync(published,{force:true});
      console.error('[report-export]',jobId,e?.code??e?.name);
      await fail('Report failed. Retry from the start. Reference '+jobId);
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
    // The claim and completion commit together. A process exit releases the lock and
    // rolls back the claim. Old processing rows can also be reclaimed after a fenced upgrade.
    const processed = await runWithTenantContext({tenantId},()=>db.transaction(async tx=>{
      const [row]=await tx.query(
        `SELECT id, tenant_id, user_id, payload, format FROM report_exports
          WHERE tenant_id=$1 AND status IN ('pending','processing')
          ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[tenantId]);
      if(!row)return false;
      if(row.tenant_id!==tenantId)throw Error('Export tenant mismatch');
      await tx.execute("UPDATE report_exports SET status='processing',file_path=NULL WHERE tenant_id=$1 AND id=$2",[tenantId,row.id]);
      lastShop=tenantId;
      await processJobRow(row,tx);
      return true;
    }));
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
