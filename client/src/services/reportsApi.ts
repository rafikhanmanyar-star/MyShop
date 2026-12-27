import { apiClient } from './apiClient';

export type ReportCatalogEntry = {
  category: string;
  slug: string;
  title: string;
  description?: string;
};

export type ReportDataResponse = {
  rowKinds?: ('detail'|'total')[];
  grossProfit?:number;
  accountsByLine?:Record<string,{id:string;code:string;name:string;amount:number}[]>;
  interims?:(import('../../../server/shared/interim').Interim|null)[];
  rowRefs?:(string|null)[];
  closingIds?:(string|null)[];
  meta: { shop?:string; scope?:string; category: string; reportSlug: string; limit: number; offset: number };
  columns: string[];
  rows: (string | number | null)[][];
  total: number;
  /** Caveats shown under the table (WP-20: approximate category history before the upgrade). */
  notes?: string[];
};

export type ExportJobResponse = {
  id: string;
  status: string;
  format?: string;
  filePath?: string | null;
  errorMessage?: string | null;
  createdAt?: string;
  completedAt?: string | null;
};

export type AuditSummaryResponse = {
  checksComplete:boolean;
  voidTransactions: { count: number; trend: string };
  cancelledInvoices: { count: number; trend: string };
  discountAudit: { linesWithDiscount: number };
  priceOverrides: { lineCount: number };
  systemLogs: { entries: number; failedEntries: number; topModules: { module: string; count: number }[] };
  suspicious: { label: string; detail: string }[];
  range: { from: string; to: string };
};

export interface ExecutiveSummaryResponse {
  kpis: {
    totalSales: number;
    netSales: number;
    lineCost?:number|null;
    netProfit: number|null;
    grossMarginPct: number|null;
    discounts: number;
    taxes: number;
    expenses: number;
    /** uat.32: posted stock losses less gains (51002), whole shop only; null with a branch filter. */
    stockLosses?: number | null;
    refunds: number;
    cashInHand: number | null;
    receivables: number | null;
    averageOrderValue: number;
    orders: number;
  };
  series: {
    topProducts: { label: string; value: number }[];
    topBranches: { label: string; value: number }[];
    revenueTrend: { day: string; revenue: number }[];
  };
  generatedAt: string;
}

export const reportsApi = {
  trace(category:string,slug:string,ref:string,from:string,to:string,branch:string|null,signal:AbortSignal){
    const q=new URLSearchParams({trace:ref,from,to});
    if(branch)q.set('branchId',branch);
    return apiClient.get<any>('/shop/reports/data/'+category+'/'+slug+'?'+q,undefined,signal);
  },
  savedClosing(id:string,from:string,to:string,branch:string|null,signal:AbortSignal){
    const q=new URLSearchParams({closingId:id,from,to});
    if(branch)q.set('branchId',branch);
    return apiClient.get<any>('/shop/reports/data/cash_shift/shift-closing-z-report?'+q,undefined,signal);
  },
  catalog() {
    return apiClient.get<{ items: ReportCatalogEntry[] }>('/shop/reports/catalog');
  },
  reportData(params: {
    category: string;
    slug: string;
    from: string;
    to: string;
    branchId?: string | null;
    limit?: number;
    offset?: number;
    complete?:boolean;
    signal?:AbortSignal;
    /** UAT25 I-03: read the whole shop even when a branch is selected (the Accounting overview is shop-wide). */
    shopWide?: boolean;
  }) {
    const q = new URLSearchParams({
      from: params.from,
      to: params.to,
      limit: String(params.limit ?? 100),
      offset: String(params.offset ?? 0),
    });
    if(params.complete)q.set('complete','1');
    if (params.branchId) q.set('branchId', params.branchId);
    if (params.shopWide && !params.branchId) {
      return apiClient.getWithoutBranch<ReportDataResponse>(
        `/shop/reports/data/${encodeURIComponent(params.category)}/${encodeURIComponent(params.slug)}?${q.toString()}`);
    }
    return apiClient.get<ReportDataResponse>(
      `/shop/reports/data/${encodeURIComponent(params.category)}/${encodeURIComponent(params.slug)}?${q.toString()}`,undefined,params.signal
    );
  },
  queueReportExport(body: {
    format: 'csv';
    reportCategory: string;
    reportSlug: string;
    from: string;
    to: string;
    branchId?: string | null;
    savedReportId?: string | null;
  }) {
    return apiClient.post<{ id: string; status: string; message?: string }>('/shop/reports/exports', body);
  },
  getExportJob(id: string) {
    return apiClient.get<ExportJobResponse>(`/shop/reports/exports/${encodeURIComponent(id)}`);
  },
  downloadExportBlob(id: string) {
    return apiClient.getBlob(`/shop/reports/exports/${encodeURIComponent(id)}/download`);
  },
  executiveSummary(params: {
    explicitStore?: boolean;
    from: string;
    to: string;
    branchId?: string | null;
    warehouseId?: string | null;
    customerId?: string | null;
    supplierId?: string | null;
    categoryId?: string | null;
    brandId?: string | null;
    productId?: string | null;
    userId?: string | null;
    paymentMethod?: string | null;
    status: string;
    search?: string | null;
  }) {
    const q = new URLSearchParams({
      from: params.from,
      to: params.to,
      status: params.status || 'Completed',
    });
    const add = (key: string, val: string | null | undefined) => {
      const v = typeof val === 'string' ? val.trim() : '';
      if (v) q.set(key, v);
    };
    add('branchId', params.branchId ?? undefined);
    add('warehouseId', params.warehouseId ?? undefined);
    add('customerId', params.customerId ?? undefined);
    add('supplierId', params.supplierId ?? undefined);
    add('categoryId', params.categoryId ?? undefined);
    add('brandId', params.brandId ?? undefined);
    add('productId', params.productId ?? undefined);
    add('userId', params.userId ?? undefined);
    add('paymentMethod', params.paymentMethod ?? undefined);
    add('search', params.search ?? undefined);
    if(params.explicitStore)return apiClient.getExecutiveReport<ExecutiveSummaryResponse>(q.toString(),params.branchId||null);
    return apiClient.get<ExecutiveSummaryResponse>(`/shop/reports/executive-summary?${q.toString()}`);
  },
  listSaved() {
    return apiClient.get<{ items: unknown[] }>('/shop/reports/saved');
  },
  createSaved(body: { name: string; categorySlug: string; definition: unknown; isShared?: boolean }) {
    return apiClient.post<{ id: string }>('/shop/reports/saved', body);
  },
  deleteSaved(id: string) {
    return apiClient.delete<{ ok: boolean }>(`/shop/reports/saved/${encodeURIComponent(id)}`);
  },
  listTemplates() {
    return apiClient.get<{ items: unknown[] }>('/shop/reports/templates');
  },
  upsertTemplate(body: { id?: string; name: string; moduleKey: string; definition: unknown }) {
    return apiClient.post<{ id: string }>('/shop/reports/templates', body);
  },
  listFilterPresets() {
    return apiClient.get<{ items: unknown[] }>('/shop/reports/filter-presets');
  },
  createFilterPreset(body: { name: string; filters: unknown }) {
    return apiClient.post<{ id: string }>('/shop/reports/filter-presets', body);
  },
  auditSummary(params: { from: string; to: string; branchId?: string | null }) {
    const q = new URLSearchParams({ from: params.from, to: params.to });
    if (params.branchId) q.set('branchId', params.branchId);
    return apiClient.get<AuditSummaryResponse>(`/shop/reports/audit/summary?${q.toString()}`);
  },
};
