import {reportTrace} from '../../services/reporting/reportTrace.js';
import {closingContext} from '../../services/closingContext.js';
import {validClosing} from '../../shared/validClosing.js';
import {validTemplate} from '../../shared/reportFields.js';
import { editionRouter } from '../editionRouter.js';
import express from 'express';
import fs from 'node:fs';
import path from 'path';
import { checkRole } from '../../middleware/roleMiddleware.js';
import type { TenantRequest } from '../../middleware/tenantMiddleware.js';
import { reportAccess, scopedExport, branchReport } from '../../services/reporting/reportAccess.js';
import { requireReportPermission } from '../../services/reporting/reportPermissions.js';
import { getReportingPersistenceService } from '../../services/reporting/reportingPersistenceService.js';
import { getReportingAnalyticsService } from '../../services/reporting/reportingAnalyticsService.js';
import { getReportingAuditService } from '../../services/reporting/reportingAuditService.js';
import { hybridReports,editionCatalog, findCatalogEntry } from '../../services/reporting/reportCatalog.js';
import { EDITION } from '../../config/edition.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { instantSql } from '../../utils/storageTime.js';
import { rangeBounds,reportSnapshot,runReportDataQuery } from '../../services/reporting/reportQueryRunner.js';

// The posting service supplies the enrolled branch and physical warehouse.
// Never accept a warehouse binding from a report request or saved layout.
function reportWarehouse(req:TenantRequest,branch:string|null){
  const mapping=req.app?.locals?.reportWarehouse;
  return mapping && branch && mapping.tenant===req.tenantId && mapping.branch===branch ? mapping.warehouse : null;
}
function bindingMatches(req:TenantRequest,job:any){
  const p=typeof job==='string'?JSON.parse(job):job;
  return p?.reportCategory!=='inventory'||!branchReport('inventory',p.reportSlug)||
    (p.reportWarehouse??null)===reportWarehouse(req,p.branchId);
}

function validDates(from:string,to:string) {
  return from<=to && [from,to].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d);
}
const router = editionRouter('shop/reports');

// Recheck the live role even for a previously issued session or a completed job.
router.use(async (req:TenantRequest,res,next)=>{
  try{
    if(!req.tenantId||!req.userId)return res.sendStatus(403);
    const access=await reportAccess(req.tenantId,req.userId);
    if(!access)return res.sendStatus(404);
    if(access.role!==req.user?.role)return res.sendStatus(403);
    res.locals.reportAccess=access;
    res.setHeader('Cache-Control','private, no-store');
    const selected=String(req.query.branchId||req.body?.branchId||'').trim();
    if(req.branchId&&selected&&req.branchId!==selected)return res.sendStatus(403);
    if(access.branches.size){
      const branch=req.branchId||selected;
      const data=req.path.match(/^\/data\/([^/]+)\/([^/]+)$/);
      const queue=req.path==='/exports' && req.method==='POST';
      if(data||queue){
        if(!branch||!access.branches.has(branch)||!branchReport(data?.[1]??req.body.reportCategory,data?.[2]??req.body.reportSlug))
          return res.status(403).json({error:'Select an assigned branch and a branch report.'});
        req.branchId=branch;
      }else if(!req.path.startsWith('/exports/')&&req.path!=='/catalog'){
        return res.status(403).json({error:'Shop-wide report access required.'});
      }
    }
    next();
  }catch{res.sendStatus(503)}
});

const analyst = [checkRole(['admin', 'accountant']), requireReportPermission('reports.view')];

const uploadsRoot = path.resolve(process.cwd(), 'uploads');

router.get('/catalog', ...analyst, (req: TenantRequest, res) => {
  res.json({ items: [...editionCatalog(),...(req.user?.role==='admin'?hybridReports():[])] });
});

router.get('/data/:category/:reportSlug', ...analyst, async (req: TenantRequest, res) => {
  try {
    const tenantId = req.tenantId!;
    const category = String(req.params.category || '');
    const reportSlug = String(req.params.reportSlug || '');
    const dateFrom = String(req.query.from || '').slice(0, 10);
    const dateTo = String(req.query.to || '').slice(0, 10);
    const branchId = req.branchId || (req.query.branchId ? String(req.query.branchId) : null);
    const limit = Math.min(parseInt(String(req.query.limit || '100'), 10) || 100, 5000);
    const offset = Math.max(parseInt(String(req.query.offset || '0'), 10) || 0, 0);
    if (!findCatalogEntry(category, reportSlug)) {
      return res.status(404).json({ error: 'Unknown report', code: 'UNKNOWN_REPORT' });
    }
    if (!validDates(dateFrom,dateTo)) {
      return res.status(400).json({ error: 'Invalid date range', code: 'BAD_RANGE' });
    }
    if(hybridReports().some(r=>r.slug===reportSlug)&&req.user?.role!=='admin')return res.sendStatus(403);
    if(category==='audit'&&req.user?.role!=='admin')return res.sendStatus(403);
    if(req.query.trace!==undefined){
      // A branch-only performance grant does not grant access to individual receipts.
      if(res.locals.reportAccess.branches.size)return res.sendStatus(403);
      const ref=req.query.trace;
      if(typeof ref!=='string'||!ref.trim()||ref.length>512)return res.sendStatus(400);
      const db=getDatabaseService();
      const range=await rangeBounds(tenantId,dateFrom,dateTo,db.getType());
      const answer=await db.reportSnapshot(tenantId,()=>reportTrace(category+'/'+reportSlug,ref,tenantId,branchId,range));
      if(!answer)return res.sendStatus(404);
      return res.json(answer);
    }
    if(req.query.closingId!==undefined){
      if(category!=='cash_shift'||reportSlug!=='shift-closing-z-report'||(EDITION!=='simple'&&req.user?.role!=='admin'))
        return res.sendStatus(403);
      const db=getDatabaseService();
      const {start,endExclusive,tz}=await rangeBounds(tenantId,dateFrom,dateTo,db.getType());
      const [row]=await db.query(`SELECT cs.id,cs.z_snapshot,cs.z_snapshot_version,cs.opening_cash,cs.business_date::text business,
        cs.closing_cash_expected,cs.closing_cash_actual,cs.variance_amount,
        to_char(${instantSql('cs.opening_time')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') opened,
        to_char(${instantSql('cs.closing_time')} AT TIME ZONE $6,'YYYY-MM-DD HH24:MI:SS') closed,
        COALESCE(u.name,u.username) cashier
        FROM cashier_shifts cs LEFT JOIN users u ON u.tenant_id=cs.tenant_id AND u.id=cs.cashier_id
        WHERE cs.tenant_id=$1 AND cs.id=$2 AND cs.status='closed' AND cs.z_snapshot IS NOT NULL
          AND cs.opening_time>=$3 AND cs.opening_time<$4
          AND ($5::text IS NULL OR EXISTS(SELECT FROM shop_terminals t
            WHERE t.id=cs.terminal_id AND t.tenant_id=cs.tenant_id AND t.branch_id=$5))`,
        [tenantId,String(req.query.closingId),start,endExclusive,req.branchId||branchId,tz]);
      if(!row?.closed || !validClosing(row.z_snapshot,row))return res.sendStatus(404);
      res.setHeader('Cache-Control','private, no-store');
      return res.json({shop:res.locals.reportAccess.shop,id:row.id,openedAt:row.opened,closedAt:row.closed,businessDate:row.business||row.opened.slice(0,10),businessDateSource:row.business?'stored':'opening',
        openingCash:Number(row.opening_cash),cashier:row.cashier,...await closingContext(tenantId,row.id,row.z_snapshot.stats),snapshot:row.z_snapshot});
    }
    const params={
      tenantId,
      dateFrom,
      dateTo,
      hybridBuyer:req.userRole==='admin',
      branchId:req.branchId||branchId,
      reportWarehouse:reportWarehouse(req,branchId),
      limit,
      offset,
    };
    const data=req.query.complete==='1' ? await reportSnapshot(category,reportSlug,params,()=>res.destroyed)
      :await runReportDataQuery(category,reportSlug,params);
    res.setHeader('Cache-Control','private, no-store');
    // Descriptive scope is independent of permission to run the report.
    const selected=branchReport(category,reportSlug)||[
      'receipt-register','cash-drawer-summary','register-activity','income-summary','tax-report',
      'expense-analysis','cost-of-goods-sold','customer-purchase-history','top-customers',
      'customer-retention','customer-lifetime-value','repeat-purchase-analysis','loyalty-reports',
      'void-transactions','cancelled-invoices','discount-audit','price-override-audit','suspicious-activity-detection'
    ].includes(reportSlug);
    if(res.locals.reportAccess.branches.size)delete data.rowRefs;
    const scope=params.branchId&&selected?'Selected branch':params.branchId?'Shop-wide':'Whole shop';
    res.json({ meta: { category, reportSlug, limit, offset,scope,shop:res.locals.reportAccess.shop }, ...data });
  } catch (e: any) {
    if(e?.code==='NO_BRANCH_WAREHOUSE')return res.status(409).json({error:e.message,code:e.code});
    const ref=crypto.randomUUID().slice(0,8);
    console.error('[reports] data',ref,e?.code??e?.name);
    res.status(500).json({ error: 'Report failed. Retry from the start. Reference '+ref });
  }
});

router.get('/executive-summary', ...analyst, requireReportPermission('reports.financial'), async (req: TenantRequest, res) => {
  try {
    const tenantId = req.tenantId!;
    const dateFrom = String(req.query.from || '').slice(0, 10);
    const dateTo = String(req.query.to || '').slice(0, 10);
    const branchId = req.branchId || (req.query.branchId ? String(req.query.branchId) : null);
    const warehouseId = req.query.warehouseId ? String(req.query.warehouseId) : null;
    const customerId = req.query.customerId ? String(req.query.customerId) : null;
    const supplierId = req.query.supplierId ? String(req.query.supplierId) : null;
    const categoryId = req.query.categoryId ? String(req.query.categoryId) : null;
    const brandId = req.query.brandId ? String(req.query.brandId) : null;
    const productId = req.query.productId ? String(req.query.productId) : null;
    const userId = req.query.userId ? String(req.query.userId) : null;
    const paymentMethod = req.query.paymentMethod ? String(req.query.paymentMethod) : null;
    const status = req.query.status != null ? String(req.query.status) : 'Completed';
    const search = req.query.search ? String(req.query.search) : null;
    if (!validDates(dateFrom,dateTo)) {
      return res.status(400).json({ error: 'Invalid date range', code: 'BAD_RANGE' });
    }
    const svc = getReportingAnalyticsService();
    const data = await svc.getExecutiveSummary({
      tenantId,
      dateFrom,
      dateTo,
      branchId,
      warehouseId,
      customerId,
      supplierId,
      categoryId,
      brandId,
      productId,
      userId,
      paymentMethod,
      status,
      search,
    });
    res.json(data);
  } catch (e: any) {
    console.error('[reports] executive-summary', e);
    res.status(500).json({ error: 'Failed to load executive summary', message: e?.message });
  }
});

router.get('/saved', ...analyst, async (req: TenantRequest, res) => {
  const rows = await getReportingPersistenceService().listSavedReports(req.tenantId!, req.userId!);
  res.json({ items: rows });
});

router.post('/saved', ...analyst, async (req: TenantRequest, res) => {
  const { name, categorySlug, definition, isShared } = req.body || {};
  if (!name || !categorySlug) {
    return res.status(400).json({ error: 'name and categorySlug are required' });
  }
  const out = await getReportingPersistenceService().createSavedReport({
    tenantId: req.tenantId!,
    userId: req.userId!,
    name: String(name),
    categorySlug: String(categorySlug),
    definition,
    isShared: Boolean(isShared) && req.user?.role === 'admin',
  });
  res.status(201).json(out);
});

router.delete('/saved/:id', ...analyst, async (req: TenantRequest, res) => {
  await getReportingPersistenceService().deleteSavedReport(
    req.tenantId!,
    req.userId!,
    req.params.id,
    req.user?.role || ''
  );
  res.json({ ok: true });
});

router.get('/templates', ...analyst, async (req: TenantRequest, res) => {
  const items = await getReportingPersistenceService().listTemplates(req.tenantId!,req.userId!);
  res.json({ items });
});

router.post('/templates', ...analyst, requireReportPermission('reports.custom'), async (req: TenantRequest, res) => {
  const { id, name, moduleKey, definition } = req.body || {};
  if(!validTemplate(name,moduleKey,definition))return res.status(400).json({error:'Choose a valid name and supported fields.'});
  if (!name || !moduleKey) {
    return res.status(400).json({ error: 'name and moduleKey are required' });
  }
  const out = await getReportingPersistenceService().upsertTemplate({
    tenantId: req.tenantId!,
    userId: req.userId!,
    id: id ? String(id) : undefined,
    name: String(name),
    moduleKey: String(moduleKey),
    definition,
  });
  if(!out)return res.sendStatus(404);
  res.status(201).json(out);
});

router.get('/filter-presets', ...analyst, async (req: TenantRequest, res) => {
  const items = await getReportingPersistenceService().listFilterPresets(req.tenantId!, req.userId!);
  res.json({ items });
});

router.post('/filter-presets', ...analyst, async (req: TenantRequest, res) => {
  const { name, filters } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  const out = await getReportingPersistenceService().createFilterPreset({
    tenantId: req.tenantId!,
    userId: req.userId!,
    name: String(name),
    filters,
  });
  res.status(201).json(out);
});

router.post(
  '/exports',
  checkRole(['admin', 'accountant']),
  requireReportPermission('reports.export'),
  async (req: TenantRequest, res) => {
    const { format, reportCategory, reportSlug, from, to, branchId, savedReportId } = req.body || {};
    if (!format) return res.status(400).json({ error: 'format is required' });
    const dateFrom = String(from || '').slice(0, 10);
    const dateTo = String(to || '').slice(0, 10);
    if (typeof reportCategory!=='string'||typeof reportSlug!=='string'||!reportCategory||!reportSlug) {
      return res.status(400).json({ error: 'reportCategory and reportSlug are required for async export' });
    }
    if(hybridReports().some(r=>r.slug===reportSlug)&&req.user?.role!=='admin')return res.sendStatus(403);
    if(reportCategory==='audit'&&req.user?.role!=='admin')return res.sendStatus(403);
    if (!findCatalogEntry(String(reportCategory), String(reportSlug))) {
      return res.status(400).json({ error: 'Unknown report', code: 'UNKNOWN_REPORT' });
    }
    if (!validDates(dateFrom,dateTo)) {
      return res.status(400).json({ error: 'Invalid date range', code: 'BAD_RANGE' });
    }
    const out = await getReportingPersistenceService().createExportJob({
      tenantId: req.tenantId!,
      userId: req.userId!,
      format: String(format),
      savedReportId: savedReportId ? String(savedReportId) : null,
      payload: {
        reportCategory: String(reportCategory),
        reportSlug: String(reportSlug),
        dateFrom,
        dateTo,
        branchId: req.branchId || (branchId ? String(branchId) : null),
        reportWarehouse:reportWarehouse(req,req.branchId || (branchId ? String(branchId) : null)),
        hybridBuyer: req.userRole==='admin' && ['sales-by-customer','top-customers','customer-purchase-history','customer-retention','customer-lifetime-value','repeat-purchase-analysis'].includes(String(reportSlug)),
        format: String(format),
      },
    });
    res.status(202).json({
      ...out,
      message: 'Export queued. Poll GET /api/shop/reports/exports/:id until status is completed, then download.',
    });
  }
);

router.get(
  '/exports/:id',
  checkRole(['admin', 'accountant']),
  requireReportPermission('reports.export'),
  async (req: TenantRequest, res) => {
    const row = await getReportingPersistenceService().getExportJob(
      req.tenantId!,
      req.userId!,
      req.user?.role || '',
      req.params.id
    );
    if (!row) return res.status(404).json({ error: 'Not found' });
    const r = row as any;
    if(!scopedExport(r.payload,res.locals.reportAccess,req.branchId)||!bindingMatches(req,r.payload))return res.sendStatus(403);
    res.json({
      id: r.id,
      status: r.status,
      format: r.format,
      filePath: undefined,
      errorMessage: r.error_message,
      createdAt: r.created_at,
      completedAt: r.completed_at,
    });
  }
);

router.get(
  '/exports/:id/download',
  checkRole(['admin', 'accountant']),
  requireReportPermission('reports.export'),
  async (req: TenantRequest, res) => {
    const row = await getReportingPersistenceService().getExportJob(
      req.tenantId!,
      req.userId!,
      req.user?.role || '',
      req.params.id
    );
    if (!row) return res.status(404).json({ error: 'Not found' });
    const r = row as any;
    if (!scopedExport(r.payload,res.locals.reportAccess,req.branchId)||!bindingMatches(req,r.payload)) {
      return res.status(403).json({ error: 'Export outside current access. Run the report again.' });
    }
    if (r.status !== 'completed' || !r.file_path) {
      return res.status(409).json({ error: 'Export not ready', status: r.status });
    }
    const rel = String(r.file_path).replace(/\\/g, '/');
    if (!req.tenantId || r.tenant_id !== req.tenantId || r.id !== req.params.id ||
        !/^[A-Za-z0-9_-]+$/.test(req.tenantId) || !/^[A-Za-z0-9_-]+$/.test(r.id) ||
        rel !== `exports/${req.tenantId}/${r.id}.csv`) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const abs = path.resolve(uploadsRoot, rel);
    if (!fs.existsSync(abs)) return res.status(404).json({ error: 'File missing' });
    const payload=typeof r.payload==='string'?JSON.parse(r.payload):r.payload;
    const name=[payload.reportSlug,payload.dateFrom,payload.dateTo].join('-').replace(/[^A-Za-z0-9-]/g,'')+'.csv';
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    fs.createReadStream(abs).pipe(res);
  }
);

router.get(
  '/audit/summary',
  checkRole(['admin']),
  requireReportPermission('reports.audit'),
  async (req: TenantRequest, res) => {
    const tenantId = req.tenantId!;
    const dateFrom = String(req.query.from || '').slice(0, 10);
    const dateTo = String(req.query.to || '').slice(0, 10);
    const branchId = req.branchId || (req.query.branchId ? String(req.query.branchId) : null);
    if (!validDates(dateFrom,dateTo)) {
      return res.status(400).json({ error: 'Invalid date range', code: 'BAD_RANGE' });
    }
    res.setHeader('Cache-Control','private, no-store');
    try{
      const data=await getReportingAuditService().getAuditSummary({tenantId,dateFrom,dateTo,branchId});
      res.json(data);
    }catch{
      res.status(503).json({error:'Audit checks unavailable. Retry to see current results.'});
    }
  }
);

export default router;
