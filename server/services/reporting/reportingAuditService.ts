import {voidSignalsSql, signalBasis} from './voidSignals.js';
import { getDatabaseService } from '../databaseService.js';

import {rangeBounds} from './reportQueryRunner.js';

export type AuditSummaryInput = {
  tenantId: string;
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
};

export class ReportingAuditService {
  async getAuditSummary(input: AuditSummaryInput) {
    const db = getDatabaseService();
    const { start, endExclusive } = await rangeBounds(input.tenantId,input.dateFrom,input.dateTo,db.getType());
    const br = input.branchId?.trim() || null;

    const branchClause = `AND (COALESCE(CAST($4 AS TEXT), '') = '' OR s.branch_id = CAST($4 AS TEXT))`;
    const paramsBase = [input.tenantId, start, endExclusive, br];

    const voidRows = await db.query(
      `SELECT COUNT(*) AS c FROM shop_sales s
       WHERE s.tenant_id = $1 AND s.status = 'Void'
         AND s.created_at >= $2 AND s.created_at < $3 ${branchClause}`,
      paramsBase
    );
    const voidCount = Number((voidRows[0] as any)?.c ?? 0);

    const cancelRows = await db.query(
      `SELECT COUNT(*) AS c FROM shop_sales s
       WHERE s.tenant_id = $1 AND s.status IN ('Void', 'Refunded')
         AND s.created_at >= $2 AND s.created_at < $3 ${branchClause}`,
      paramsBase
    );
    const cancelledCount = Number((cancelRows[0] as any)?.c ?? 0);

    const discountRows = await db.query(
      `SELECT COUNT(*) AS c FROM shop_sales s
       WHERE s.tenant_id = $1 AND s.discount_total > 0
         AND s.created_at >= $2 AND s.created_at < $3 ${branchClause}`,
      paramsBase
    );
    const discountAuditLines = Number((discountRows[0] as any)?.c ?? 0);

    const priceRows = await db.query(
      `SELECT COUNT(*) AS c
       FROM shop_sale_items si
       JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
       JOIN shop_products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
       WHERE si.tenant_id = $1 AND s.status = 'Completed'
         AND s.created_at >= $2 AND s.created_at < $3
         ${branchClause}
         AND ABS(si.unit_price - p.retail_price) > 0.01`,
      paramsBase
    );
    const priceOverrides = Number((priceRows[0] as any)?.c ?? 0);

    let systemLogCount = 0;
    let failedLogCount = 0;
    let recentModules: { module: string; count: number }[] = [];
    {
      const lr = await db.query(
        `SELECT COUNT(*) AS c FROM system_logs WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3`,
        [input.tenantId, start, endExclusive]
      );
      systemLogCount = Number((lr[0] as any)?.c ?? 0);
      const fr = await db.query(
        `SELECT COUNT(*) AS c FROM system_logs
         WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
           AND error IS NOT NULL AND LENGTH(TRIM(error)) > 0`,
        [input.tenantId, start, endExclusive]
      );
      failedLogCount = Number((fr[0] as any)?.c ?? 0);
      for(const counts of [lr,fr]){
        if(counts.length!==1 || (counts[0] as any)?.c==null || !Number.isSafeInteger(Number((counts[0] as any).c)))throw Error('Incomplete audit logs');
      }
      const mod = await db.query(
        `SELECT module, COUNT(*) AS c FROM system_logs
         WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
         GROUP BY module ORDER BY c DESC LIMIT 8`,
        [input.tenantId, start, endExclusive]
      );
      recentModules = mod.map((r: any) => ({ module: r.module, count: Number(r.c) }));
    }

    for(const rows of [voidRows,cancelRows,discountRows,priceRows] as any[][]){
      if(rows.length!==1 || rows[0].c==null || !Number.isSafeInteger(Number(rows[0].c)))throw Error('Incomplete audit counts');
    }
    const suspicious: {label:string;detail:string}[] = [];
    for(const channel of [false,true]){
      const signals=await db.query(voidSignalsSql(channel),paramsBase);
      for(const row of signals){
        suspicious.push({label:(channel?'Channel check':'Combined check')+' · '+row.cashier,
          detail:signalBasis(row,channel)});
      }
    }

    return {
      voidTransactions: { count: voidCount, trend: voidCount > 10 ? 'elevated' : 'stable' },
      cancelledInvoices: { count: cancelledCount, trend: 'stable' },
      discountAudit: { linesWithDiscount: discountAuditLines },
      priceOverrides: { lineCount: priceOverrides },
      systemLogs: { entries: systemLogCount, failedEntries: failedLogCount, topModules: recentModules },
      suspicious, checksComplete:true,
      range: { from: input.dateFrom, to: input.dateTo },
    };
  }
}

let singleton: ReportingAuditService | null = null;

export function getReportingAuditService(): ReportingAuditService {
  if (!singleton) singleton = new ReportingAuditService();
  return singleton;
}
