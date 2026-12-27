import { idempotentPost } from './idempotency';
import { apiClient } from './apiClient';
import type { DashboardStats } from './dashboardOfflineCache';

export interface DashboardOverviewResponse {
  stats: DashboardStats;
  lowStockRows: { name: string; qty: string }[];
  pendingOrders: { id: string; orderNumber: string; customer: string }[];
}

export interface ShopBranch {
  id: string;
  name: string;
  code: string;
  type: string;
  status: string;
  location: string;
  region: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  address?: string | null;
  max_delivery_distance_km?: number | string | null;
  is_active?: boolean;
}

export interface ShopProduct {
  id: string;
  name: string;
  sku: string;
  barcode: string;
  retail_price: number;
  tax_rate: number;
}

export interface ShopProductCategory {
  id: string;
  name: string;
  type: string;
  /** Parent category id when this row is a subcategory */
  parent_id?: string | null;
  /** Resized WebP path for mobile app category rail; set in Inventory → Categories */
  mobile_icon_url?: string | null;
  created_at?: string;
  /** WP-20 */
  sort_order?: number;
  archived_at?: string | null;
  merged_into_id?: string | null;
  show_on_pos?: boolean;
  show_on_reports?: boolean;
  show_on_mobile?: boolean;
  item_count?: number;
}

export interface CategoryShowOn {
  pos?: boolean;
  reports?: boolean;
  mobile?: boolean;
}

export interface CategoryOverview {
  categories: ShopProductCategory[];
  totalItems: number;
  uncategorisedCount: number;
}

export interface CategoryStats {
  items: number;
  sales30d: number;
  itemSharePct: number;
  stockValue: number;
  lowCount: number;
  outCount: number;
  days: number;
}

/** Tenant catalog brand (Inventory → Brands); linked on SKU + mobile filter */
export interface ShopBrand {
  id: string;
  name: string;
  logo_url?: string | null;
  is_active?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ShopBankAccount {
  id: string;
  name: string;
  code?: string;
  /** Linked chart of accounts row id */
  chart_account_id?: string;
  chartAccountId?: string;
  /** Chart of accounts code (e.g. AST-100, AST-101) when linked */
  chart_code?: string;
  account_type: string;
  currency: string;
  balance?: number;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ShopVendor {
  id: string;
  name: string;
  company_name?: string;
  contact_no?: string;
  email?: string;
  address?: string;
  description?: string;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

/** Standard JSON shape for product create/update/get-by-id. */
export interface ProductApiResult {
  success: boolean;
  message?: string;
  data?: Record<string, unknown>;
}

/** Preset tap targets for mobile home ads (POS → Mobile branding). */
export type HomePromoLinkType =
  | 'none'
  | 'products'
  | 'offers'
  | 'deals'
  | 'recipes'
  | 'voice_order'
  | 'budget'
  | 'utilities'
  | 'feedback'
  | 'custom';

/** Mobile home ad carousel slide — edited under POS → Mobile branding */
export interface HomePromoSlide {
  image_url: string;
  link_type?: HomePromoLinkType;
  link_url?: string | null;
  title?: string | null;
}

/** Sidebar / header company display (GET /shop/organization) */
export interface OrganizationProfile {
  id: string;
  name: string;
  company_name: string;
  phone: string | null;
  address: string | null;
  logo_url: string | null;
  slug: string | null;
  branch_name: string | null;
  timezone?: string;
}

export interface RegionalSettings {
  timezone: string;
}

export interface TenantBranding {
  id: string;
  tenant_id: string;
  logo_url: string | null;
  logo_dark_url: string | null;
  primary_color: string;
  secondary_color: string;
  accent_color: string;
  font_family: string;
  theme_mode: string;
  /** Parsed JSON array from tenant_branding.home_promo_slides */
  home_promo_slides?: HomePromoSlide[];
  /** Seconds between carousel slides (3–30) */
  home_promo_interval_seconds?: number;
  created_at?: string;
  updated_at?: string;
}

export const shopApi = {
  getSyncBootstrap: () => apiClient.get<unknown>('/shop/sync/bootstrap'),
  getSyncChanges: (since?: string) =>
    apiClient.get<unknown>(
      since
        ? `/shop/sync/changes?since=${encodeURIComponent(since)}&forPos=1`
        : '/shop/sync/changes?forPos=1'
    ),
  getDashboardOverview: () => apiClient.get<DashboardOverviewResponse>('/shop/dashboard/overview'),

  getBranches: () => apiClient.get<ShopBranch[]>('/shop/branches'),
  createBranch: (data: any) => apiClient.post('/shop/branches', data),
  updateBranch: (id: string, data: any) => apiClient.put(`/shop/branches/${id}`, data),
  getBranchDeleteStatus: (id: string) => apiClient.get<{ canDelete: boolean; hasTransactions: boolean; terminalCount: number; hasInventory: boolean; message?: string }>(`/shop/branches/${id}/delete-status`),
  deleteBranch: (id: string) => apiClient.delete(`/shop/branches/${id}`),

  getWarehouses: () => apiClient.get<any[]>('/shop/warehouses'),
  createWarehouse: (data: any) => apiClient.post('/shop/warehouses', data),

  getTerminals: () => apiClient.get<any[]>('/shop/terminals'),
  createTerminal: (data: any) => apiClient.post('/shop/terminals', data),
  updateTerminal: (id: string, data: any) => apiClient.put(`/shop/terminals/${id}`, data),
  deleteTerminal: (id: string) => apiClient.delete(`/shop/terminals/${id}`),

  getShopCategories: () => apiClient.get<ShopProductCategory[]>('/shop/categories'),
  createShopCategory: (data: { name: string; parentId?: string | null; mobileIconUrl?: string | null; showOn?: CategoryShowOn }) =>
    apiClient.post<{ id: string }>('/shop/categories', data),
  updateShopCategory: (
    id: string,
    data: { name?: string; parentId?: string | null; mobileIconUrl?: string | null; showOn?: CategoryShowOn }
  ) => apiClient.put(`/shop/categories/${id}`, data),
  deleteShopCategory: (id: string) => apiClient.delete(`/shop/categories/${id}`),
  /** WP-20: Categories tab — tree with item counts + Uncategorised count. */
  getCategoryOverview: (includeArchived = false) =>
    apiClient.get<CategoryOverview>(`/shop/categories/overview${includeArchived ? '?includeArchived=1' : ''}`),
  getCategoryStats: (id: string, days = 30) =>
    apiClient.get<CategoryStats>(`/shop/categories/${encodeURIComponent(id)}/stats?days=${days}`),
  mergeCategory: (id: string, intoId: string) =>
    apiClient.post<{ moved: number; archived: string[] }>(`/shop/categories/${encodeURIComponent(id)}/merge`, { intoId }),
  archiveCategory: (id: string, moveItemsTo?: string | null) =>
    apiClient.post<{ moved: number; archived: string[] }>(
      `/shop/categories/${encodeURIComponent(id)}/archive`,
      moveItemsTo === undefined ? {} : { moveItemsTo }
    ),
  restoreCategory: (id: string) => apiClient.post(`/shop/categories/${encodeURIComponent(id)}/restore`, {}),
  assignCategory: (productIds: string[], categoryId: string | null) =>
    apiClient.post<{ assigned: number }>('/shop/categories/assign', { productIds, categoryId }),

  getShopBrands: () => apiClient.get<ShopBrand[]>('/shop/brands'),
  createShopBrand: (data: { name: string }) =>
    apiClient.post<{ id: string; message?: string }>('/shop/brands', data),
  updateShopBrand: (id: string, data: { name: string }) => apiClient.put(`/shop/brands/${id}`, data),
  deleteShopBrand: (id: string) => apiClient.delete(`/shop/brands/${id}`),

  getProducts: () => apiClient.get<ShopProduct[]>('/shop/products'),
  getPopularProducts: (limit = 10) => apiClient.get<ShopProduct[]>(`/shop/popular-products?limit=${limit}`),
  getProduct: (id: string) => apiClient.get<ProductApiResult>(`/shop/products/${encodeURIComponent(id)}`),
  createProduct: (data: any) => apiClient.post<ProductApiResult>('/shop/products', data),
  updateProduct: (id: string, data: any) => apiClient.put<ProductApiResult>(`/shop/products/${encodeURIComponent(id)}`, data),
  getProductDeleteStatus: (id: string) => apiClient.get<{ canDelete: boolean; message?: string }>(`/shop/products/${id}/delete-status`),
  deleteProduct: (id: string) => apiClient.delete(`/shop/products/${id}`),
  uploadImage: (file: File) => {
    const formData = new FormData();
    formData.append('image', file);
    return apiClient.post<{ imageUrl: string }>('/shop/upload-image', formData);
  },
  /** Server resizes to 256×256 WebP for the mobile category rail */
  uploadCategoryIcon: (file: File) => {
    const formData = new FormData();
    formData.append('image', file);
    return apiClient.post<{ imageUrl: string }>('/shop/upload-category-icon', formData);
  },

  getInventory: () => apiClient.get<any[]>('/shop/inventory'),
  /** Paginated SKU + stock (single round-trip; use for inventory UI). */
  getInventorySkus: (params?: {
    page?: number;
    limit?: number;
    search?: string;
    stockFilter?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    /** Bypass server SKU list cache after procurement / adjustments */
    skipCache?: boolean;
    /** Faster POS catalog (large tenants like oBo grocery). */
    forPos?: boolean;
  }) => {
    const q = new URLSearchParams();
    if (params?.page != null) q.set('page', String(params.page));
    if (params?.limit != null) q.set('limit', String(params.limit));
    if (params?.search) q.set('search', params.search);
    if (params?.stockFilter) q.set('stockFilter', params.stockFilter);
    if (params?.sortBy) q.set('sortBy', params.sortBy);
    if (params?.sortDir) q.set('sortDir', params.sortDir);
    if (params?.skipCache) q.set('skipCache', '1');
    if (params?.forPos) q.set('forPos', '1');
    const qs = q.toString();
    return apiClient.get<{
      items: any[];
      total: number;
      page: number;
      limit: number;
      serverMs?: number;
      routeMs?: number;
    }>(`/shop/inventory/skus${qs ? `?${qs}` : ''}`);
  },
  getAdjustmentLots:(productId:string,warehouseId:string)=>apiClient.get<{rows:{id:string;batch_no:string;expiry:string|null;quantity_remaining:string;eligible:boolean}[]}>(
    '/shop/inventory/expiry-summary?'+new URLSearchParams({productId,warehouseId})),
  getInventoryExpirySummary: () => apiClient.get<any>('/shop/inventory/expiry-summary'),
  updateInventoryBatchExpiry: (batchId: string, data: { expiryDate: string }) =>
    apiClient.patch<{ id: string; expiry_date: string }>(`/shop/inventory/batches/${batchId}/expiry`, data),
  adjustInventory: (data: any) => apiClient.post('/shop/inventory/adjust', data),
  getMovements: (productId?: string, limit?: number) => {
    const q = new URLSearchParams();
    if (productId) q.set('productId', productId);
    if (limit != null) q.set('limit', String(limit));
    const qs = q.toString();
    return apiClient.get<any[]>(`/shop/inventory/movements${qs ? `?${qs}` : ''}`);
  },

  getSales: (opts?: { days?: number | null }) => {
    const d = opts?.days;
    const q = d != null && Number.isFinite(d) && d > 0 ? `?days=${encodeURIComponent(String(Math.floor(d)))}` : '';
    return apiClient.get<any[]>(`/shop/sales${q}`);
  },
  createSale: (data: any) => apiClient.post('/shop/sales', data),

  getLoyaltyMembers: () => apiClient.get<any[]>('/shop/loyalty/members'),
  createLoyaltyMember: (data: any) => apiClient.post('/shop/loyalty/members', data),
  updateLoyaltyMember: (id: string, data: any) => apiClient.put(`/shop/loyalty/members/${id}`, data),
  deleteLoyaltyMember: (id: string) => apiClient.delete(`/shop/loyalty/members/${id}`),

  getPolicies: () => apiClient.get('/shop/policies'),
  updatePolicies: (data: any) => apiClient.post('/shop/policies', data),

  /** WP-08-Q6: the shop's sales-tax settings (off unless registered). */
  getSalesTax: () => apiClient.get<SalesTaxSettings>('/shop/sales-tax'),
  /** Owner: change the sales-tax settings (audited on the server). */
  updateSalesTax: (body: { registered: boolean; registrationNo?: string; inclusive: boolean; defaultRate: number; reason?: string }) => apiClient.put<SalesTaxSettings>('/shop/sales-tax', body),
  /** Cash in the books: the drawer and safe balances, the one-time opening balance and past reconciliations. */
  getCashBooks: () => apiClient.get<CashBooks>('/shop/cash/books'),
  /** Owner, a new shop only (nothing posted to cash yet): Dr Cash on Hand / Cash in Safe, Cr Opening Balance Equity. */
  recordOpeningCash: (body: { drawer: number; safe: number; note?: string }) => idempotentPost<{ openingBalance: { id: string } }>('cash.opening_balance', '/shop/cash/opening-balance', body),
  /** Owner: what a reconciliation to this count would post (posts nothing). */
  previewCashReconciliation: (body: { countedDrawer: number; countedSafe: number; offset?: 'opening_equity' | 'over_short' }) => apiClient.post<CashReconciliationPreview>('/shop/cash/reconciliation/preview', body),
  /** Owner: post exactly the previewed reconciliation (refused if the books changed since). */
  confirmCashReconciliation: (body: { countedDrawer: number; countedSafe: number; offset?: 'opening_equity' | 'over_short'; previewHash: string; reason: string; backupReference?: string }) =>
    idempotentPost<{ reconciliation: { id: string; journalEntryId: string } }>('cash.reconciliation', '/shop/cash/reconciliation', body),
  getBankAccounts: (activeOnly = true) =>
    apiClient.get<ShopBankAccount[]>(`/shop/bank-accounts${activeOnly ? '' : '?activeOnly=false'}`),
  createBankAccount: (data: { name: string; code?: string; account_type?: string; currency?: string }) =>
    apiClient.post<{ id: string }>('/shop/bank-accounts', data),
  updateBankAccount: (id: string, data: { name?: string; code?: string; is_active?: boolean }) =>
    apiClient.put(`/shop/bank-accounts/${id}`, data),
  deleteBankAccount: (id: string) => apiClient.delete(`/shop/bank-accounts/${id}`),

  getVendors: () => apiClient.get<ShopVendor[]>('/shop/vendors'),
  createVendor: (data: { name: string; company_name?: string; contact_no?: string; email?: string; address?: string; description?: string }) =>
    apiClient.post<ShopVendor>('/shop/vendors', data),
  updateVendor: (id: string, data: Partial<ShopVendor>) => apiClient.put(`/shop/vendors/${id}`, data),
  deleteVendor: (id: string) => apiClient.delete(`/shop/vendors/${id}`),

  getOrganization: () => apiClient.get<OrganizationProfile>('/shop/organization'),

  getRegionalSettings: () => apiClient.get<RegionalSettings>('/shop/regional-settings'),
  updateRegionalSettings: (data: RegionalSettings) =>
    apiClient.put<RegionalSettings>('/shop/regional-settings', data),

  getBranding: () => apiClient.get<TenantBranding>('/shop/branding'),
  updateBranding: (data: Partial<TenantBranding>) => apiClient.post<TenantBranding>('/shop/branding', data),

  getPosSettings: () => apiClient.get<any>('/shop/pos-settings'),
  updatePosSettings: (data: any) => apiClient.post<any>('/shop/pos-settings', data),

  getReceiptSettings: () => apiClient.get<any>('/shop/receipt-settings'),
  updateReceiptSettings: (data: any) => apiClient.post<any>('/shop/receipt-settings', data),

  incrementReprintCount: (saleId: string) => apiClient.post<any>(`/shop/sales/${saleId}/reprint`),
  getSaleByInvoiceNumber: (saleNumber: string) => apiClient.get<any>(`/shop/sales/by-invoice/${encodeURIComponent(saleNumber)}`),

  getSaleReturnEligibility: (saleId: string) =>
    apiClient.get<any>(`/shop/sales/return-eligibility/${encodeURIComponent(saleId)}`),
  /** Completed mobile order (delivered + paid) — same return workflow as POS. */
  getMobileOrderReturnEligibility: (orderNumber: string) =>
    apiClient.get<any>(`/shop/sales/mobile-return-eligibility/${encodeURIComponent(orderNumber)}`),
  /** Nested under /sales/returns — avoids some proxies/hyphen path issues */
  getSalesReturns: () => apiClient.get<any[]>('/shop/sales/returns'),
  getSalesReturn: (id: string) => apiClient.get<any>(`/shop/sales/returns/${encodeURIComponent(id)}`),
  createSalesReturn: (data: Record<string, unknown>) =>
    idempotentPost<{ id: string; returnNumber: string; totalReturnAmount: number }>('sales_return.create', '/shop/sales/returns', data),

  getOffers: () => apiClient.get<any[]>('/shop/offers'),
  getOffer: (id: string) => apiClient.get<any>(`/shop/offers/${id}`),
  createOffer: (data: Record<string, unknown>) => apiClient.post<{ id: string }>('/shop/offers', data),
  updateOffer: (id: string, data: Record<string, unknown>) => apiClient.put(`/shop/offers/${id}`, data),
  deleteOffer: (id: string) => apiClient.delete(`/shop/offers/${id}`),

  getRecipeCategories: () => apiClient.get<any[]>('/shop/admin/recipes/categories'),
  createRecipeCategory: (data: { name: string; image_url?: string | null }) =>
    apiClient.post<{ id: string }>('/shop/admin/recipes/categories', data),
  updateRecipeCategory: (id: string, data: { name?: string; image_url?: string | null }) =>
    apiClient.put(`/shop/admin/recipes/categories/${id}`, data),
  deleteRecipeCategory: (id: string) => apiClient.delete(`/shop/admin/recipes/categories/${id}`),
  getRecipes: (params?: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const qs = q.toString();
    return apiClient.get<any>(`/shop/admin/recipes${qs ? `?${qs}` : ''}`);
  },
  getRecipe: (id: string) => apiClient.get<any>(`/shop/admin/recipes/${encodeURIComponent(id)}`),
  createRecipe: (data: Record<string, unknown>) => apiClient.post<{ id: string }>('/shop/admin/recipes', data),
  updateRecipe: (id: string, data: Record<string, unknown>) =>
    apiClient.put(`/shop/admin/recipes/${encodeURIComponent(id)}`, data),
  deleteRecipe: (id: string) => apiClient.delete(`/shop/admin/recipes/${encodeURIComponent(id)}`),
  uploadRecipeImage: (file: File) => {
    const fd = new FormData();
    fd.append('image', file);
    return apiClient.post<{ imageUrl: string }>('/shop/admin/recipes/upload-image', fd);
  },
};

// --- Khata / Customer Credit API ---
export interface KhataLedgerEntry {
  id: string;
  customer_id: string;
  order_id: string | null;
  type: 'debit' | 'credit';
  amount: number;
  note: string | null;
  created_at: string;
  customer_name?: string;
  sale_number?: string;
  /** Debit rows: amount still owed on this line (linked credits + unlinked credits FIFO) */
  remaining_debit?: number;
  linked_debit_id?: string | null;
  /** WP-17: 'reversed' | 'corrected' | 'reversal' | 'correction' when the row is part of a correction */
  correction_status?: string | null;
  reverses_id?: string | null;
  payment_group_id?: string | null;
}

export interface KhataSummaryRow {
  customer_id: string;
  customer_name: string;
  total_debit: number;
  total_credit: number;
  balance: number;
}

export const khataApi = {
  getLedger: (customerId?: string) =>
    apiClient.get<KhataLedgerEntry[]>(`/shop/khata/ledger${customerId ? `?customerId=${encodeURIComponent(customerId)}` : ''}`),
  getBalance: (customerId: string) => apiClient.get<{ balance: number }>(`/shop/khata/balance/${encodeURIComponent(customerId)}`),
  getSummary: () => apiClient.get<KhataSummaryRow[]>('/shop/khata/summary'),
  getCustomerSummary: (customerId: string) =>
    apiClient.get<{ totalDebit: number; totalCredit: number; balance: number }>(`/shop/khata/customer/${encodeURIComponent(customerId)}/summary`),
  receivePayment: (data: {
    customerId: string;
    amount: number;
    note?: string;
    bankAccountId: string;
    /** Settles this debit row (partial or full); omit for unallocated payment */
    applyToLedgerId?: string;
    /** Settle multiple invoices; amounts must sum to `amount` */
    allocations?: Array<{ debitLedgerId: string; amount: number }>;
    /** Cash into a Cash account: the drawer, or the safe with a note (owner). Checked on the server (UAT F11). */
    cashSource?: { shiftId?: string; safe?: boolean; note?: string } | null;
  }) => idempotentPost<{ id: string }>('khata_payment.create', '/shop/khata/receive-payment', data),
  getCustomers: (params?: { q?: string }) =>
    apiClient.get<{ id: string; name: string; contact_no: string | null; company_name?: string | null; address?: string | null }[]>(
      `/shop/khata/customers${params?.q != null && String(params.q).trim() !== '' ? `?q=${encodeURIComponent(String(params.q).trim())}` : ''}`
    ),
  createCustomer: (data: { name: string; contactNo?: string; companyName?: string }) =>
    apiClient.post<{ id: string; name: string; contact_no: string | null; company_name?: string | null }>('/shop/khata/customers', {
      name: data.name,
      contactNo: data.contactNo,
      companyName: data.companyName,
    }),
  updateLedgerEntry: (
    entryId: string,
    data: { type: 'debit' | 'credit'; amount: number; note?: string | null }
  ) => apiClient.put<{ ok: boolean }>(`/shop/khata/ledger/${encodeURIComponent(entryId)}`, data),
  deleteLedgerEntry: (entryId: string) => apiClient.delete<{ ok: boolean }>(`/shop/khata/ledger/${encodeURIComponent(entryId)}`),
};

export interface ShopUser {
  id: string;
  username: string;
  name: string;
  role: string;
  email?: string;
  is_active: boolean;
  login_status: boolean;
  created_at?: string;
}

export interface LoggedInUser {
  id: string;
  name: string;
  role: string;
}

export const shopUserApi = {
  getLoggedInCount: () => apiClient.get<{ count: number; users: LoggedInUser[] }>('/shop/users/logged-in-count'),
  getUsers: () => apiClient.get<ShopUser[]>('/shop/users'),
  createUser: (data: any) => apiClient.post<{ id: string }>('/shop/users', data),
  updateUser: (id: string, data: any) => apiClient.put(`/shop/users/${id}`, data),
  deleteUser: (id: string) => apiClient.delete(`/shop/users/${id}`),
};

/** Delivery riders — login to rider mobile app; managed by admin only (same Settings tab as users). */
export interface ShopRider {
  id: string;
  tenant_id?: string;
  name: string;
  phone_number: string;
  is_active: boolean;
  status: string;
  created_at?: string;
  updated_at?: string;
}

export interface RiderActivityRow {
  delivery_order_id: string;
  delivery_status: string;
  assigned_at: string | null;
  accepted_at: string | null;
  picked_at: string | null;
  delivered_at: string | null;
  order_id: string;
  order_number: string;
  grand_total: number;
  delivery_address: string | null;
  payment_method: string | null;
  order_created_at: string;
}

export const shopRiderApi = {
  getRiders: () => apiClient.get<ShopRider[]>('/shop/riders'),
  createRider: (data: { name: string; phone: string; password: string }) =>
    apiClient.post<{ id: string }>('/shop/riders', data),
  setRiderPassword: (id: string, password: string) =>
    apiClient.put<{ success: boolean }>(`/shop/riders/${encodeURIComponent(id)}/password`, { password }),
  setRiderActive: (id: string, isActive: boolean) =>
    apiClient.patch<{ success: boolean }>(`/shop/riders/${encodeURIComponent(id)}/active`, { is_active: isActive }),
  getRiderActivity: (id: string, limit = 50) =>
    apiClient.get<RiderActivityRow[]>(`/shop/riders/${encodeURIComponent(id)}/activity?limit=${limit}`),
};

// --- Accounting API ---
export const accountingApi = {
  getAccounts: () => apiClient.get<any[]>('/shop/accounting/accounts'),
  /** Asset accounts (no balances) for pay-from pickers — readable by cashiers too. */
  getPayFromAccounts: () => apiClient.get<any[]>('/shop/accounting/pay-from-accounts'),
  createAccount: (data: any) => apiClient.post('/shop/accounting/accounts', data),
  updateAccount: (id: string, data: any) => apiClient.put(`/shop/accounting/accounts/${id}`, data),
  /** UAT25 MD-03: owner or accountant approves (or withdraws) an expense head; a note is required and audited. */
  setExpenseApproval: (id: string, approve: boolean, note: string) =>
    apiClient.post<any>(`/shop/accounting/accounts/${encodeURIComponent(id)}/expense-approval`, { approve, note }),
  deleteAccount: (id: string) => apiClient.delete(`/shop/accounting/accounts/${id}`),
  getJournalEntries: (limit = 200) => apiClient.get<any[]>(`/shop/accounting/journal-entries?limit=${limit}`),
  getJournalEntriesPage: (params: {
    page: number;
    limit?: number;
    search?: string;
    accountId?: string;
    sourceModule?: 'all' | 'POS' | 'MobileApp' | 'Manual' | 'Hybrid';
    /** Inclusive YYYY-MM-DD — sent to API for filtered paging */
    dateFrom?: string;
    dateTo?: string;
  }) => {
    const q = new URLSearchParams();
    q.set('page', String(params.page));
    q.set('limit', String(params.limit ?? 50));
    if (params.search?.trim()) q.set('search', params.search.trim());
    if (params.accountId) q.set('accountId',params.accountId);
    if (params.sourceModule && params.sourceModule !== 'all') {
      q.set('sourceModule', params.sourceModule);
    }
    if (params.dateFrom?.trim()) q.set('dateFrom', params.dateFrom.trim());
    if (params.dateTo?.trim()) q.set('dateTo', params.dateTo.trim());
    return apiClient.get<{ items: any[]; total: number; page: number; limit: number }>(
      `/shop/accounting/journal-entries?${q.toString()}`
    );
  },
  postJournalEntry: (data: any) => idempotentPost('journal_entry.create', '/shop/accounting/journal-entries', data),
  updateJournalEntry: (id: string, data: any) => apiClient.put(`/shop/accounting/journal-entries/${id}`, data),
  deleteJournalEntry: (id: string) => apiClient.delete(`/shop/accounting/journal-entries/${id}`),
  getFinancialSummary: () => apiClient.get<any>('/shop/accounting/summary'),
  getBankBalances: () => apiClient.get<any[]>('/shop/accounting/bank-balances'),
  getSalesBySource: (from?: string, to?: string) => {
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    const s = q.toString();
    return apiClient.get<any>(`/shop/accounting/sales-by-source${s ? `?${s}` : ''}`);
  },
  getDailyTrend: (opts?: number | { days?: number; from?: string; to?: string }) => {
    const q = new URLSearchParams();
    if (opts && typeof opts === 'object' && opts.from && opts.to) {
      q.set('from', opts.from);
      q.set('to', opts.to);
    } else {
      const days = typeof opts === 'number' ? opts : opts?.days ?? 30;
      q.set('days', String(days));
    }
    return apiClient.get<any>(`/shop/accounting/daily-trend?${q.toString()}`);
  },
  getBranchRevenue: (from: string, to: string) => {
    const q = new URLSearchParams();
    q.set('from', from);
    q.set('to', to);
    return apiClient.get<Array<{ branch_name: string; revenue: number }>>(`/shop/accounting/branch-revenue?${q.toString()}`);
  },
  getInventoryValueTrend: (from: string, to: string) => {
    const q = new URLSearchParams();
    q.set('from', from);
    q.set('to', to);
    return apiClient.get<{
      days: { day: string; costValue: number; retailValue: number }[];
      costNow: number;
      retailNow: number;
      costStart: number;
      retailStart: number;
    }>(`/shop/accounting/inventory-value-trend?${q.toString()}`);
  },
  getCategoryPerformance: (from?: string, to?: string) => {
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    const s = q.toString();
    return apiClient.get<any[]>(`/shop/accounting/category-performance${s ? `?${s}` : ''}`);
  },
  getInventoryIntelligence: (from: string, to: string) => {
    const q = new URLSearchParams();
    q.set('from', from);
    q.set('to', to);
    return apiClient.get<{
      categoryPerformance: any[];
      priorTotalUnits: number;
      currentTotalUnits: number;
      unitsChangePct: number;
      newCategoriesInPeriod: number;
      stockVarianceRate: number;
      warehouses: { name: string; status: 'warning' | 'optimized'; totalOnHand: number; skusOut: number }[];
    }>(`/shop/accounting/inventory-intelligence?${q.toString()}`);
  },
  getTransactions: (limit = 50, from?: string, to?: string) => {
    const q = new URLSearchParams();
    q.set('limit', String(limit));
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    return apiClient.get<any[]>(`/shop/accounting/transactions?${q.toString()}`);
  },
  clearAllTransactions: () => apiClient.post<{ success: boolean; message: string }>('/shop/accounting/clear-transactions'),

  hourlyTrend: (date: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('date', date);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{ hours: { hour: number; label: string; revenue: number; orders: number }[] }>(
      `/shop/accounting/reports/daily/hourly-trend?${q.toString()}`
    );
  },
  dailyProfitSummary: (dates: string[], branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('dates', dates.join(','));
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{
      days: number;
      totalProfit: number;
      avgProfitPerDay: number;
      /** Delivered online orders, gross, on their delivery day (uat.28 retest R-3; returns are in the executive summary). */
      onlineSales?: number;
    }>(`/shop/accounting/reports/daily/profit-summary?${q.toString()}`);
  },
  dailyProfitRange: (from: string, to: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('from', from);
    q.set('to', to);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{
      days: number;
      totalProfit: number;
      avgProfitPerDay: number;
      /** uat.32: posted stock losses less gains (51002) in the range, shop-wide; null for one branch. */
      stockLosses?: number | null;
    }>(`/shop/accounting/reports/daily/profit-summary?${q.toString()}`);
  },
  dailyReportSummary: (date: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('date', date);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{
      date: string;
      branchId: string | null;
      posSales: number;
      posReturns: number;
      netPosSales: number;
      mobileSales: number;
      mobileReturns: number;
      netMobileSales: number;
      netTotalSales: number;
      inventoryOutQty: number;
      inventoryInQty: number;
      totalExpenses: number;
      vendorPaymentsTotal: number;
      newProductsCount: number;
      khataDebitTotal: number;
      khataCreditTotal: number;
      khataNetChange: number;
      khataEntryCount: number;
      netProfitDaily: number;
    }>(`/shop/accounting/reports/daily/summary?${q.toString()}`);
  },
  dailyReportKhata: (date: string) => {
    const q = new URLSearchParams();
    q.set('date', date);
    return apiClient.get<{
      rows: Array<{
        id: string;
        created_at: string;
        type: string;
        amount: number;
        note: string;
        customer_name: string;
        sale_number: string;
      }>;
    }>(`/shop/accounting/reports/daily/khata?${q.toString()}`);
  },
  dailyReportInventoryOut: (date: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('date', date);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{ rows: any[] }>(`/shop/accounting/reports/daily/inventory-out?${q.toString()}`);
  },
  dailyReportInventoryIn: (date: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('date', date);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{ rows: any[] }>(`/shop/accounting/reports/daily/inventory-in?${q.toString()}`);
  },
  dailyReportExpenses: (date: string, branchId?: string | null) => {
    const q = new URLSearchParams();
    q.set('date', date);
    if (branchId) q.set('branchId', branchId);
    return apiClient.get<{ rows: any[] }>(`/shop/accounting/reports/daily/expenses?${q.toString()}`);
  },
  dailyReportProductsCreated: (date: string) => {
    const q = new URLSearchParams();
    q.set('date', date);
    return apiClient.get<{ rows: any[] }>(`/shop/accounting/reports/daily/products-created?${q.toString()}`);
  },
};

// --- Expenses API ---
export const expensesApi = {
  getCategories: (includeInactive?: boolean) =>
    apiClient.get<any[]>(
      `/shop/expenses/categories${includeInactive ? '?includeInactive=true' : ''}`
    ),
  createCategory: (data: { name: string; accountId: string }) => apiClient.post<any>('/shop/expenses/categories', data),
  updateCategory: (id: string, data: Partial<{ name: string; accountId: string; isActive: boolean }>) =>
    apiClient.put<any>(`/shop/expenses/categories/${encodeURIComponent(id)}`, data),
  list: (params?: {
    fromDate?: string;
    toDate?: string;
    categoryId?: string;
    accountId?: string;
    vendorId?: string;
    paymentMethod?: string;
    search?: string;
    limit?: number;
    offset?: number;
    page?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.fromDate) q.set('fromDate', params.fromDate);
    if (params?.toDate) q.set('toDate', params.toDate);
    if (params?.categoryId) q.set('categoryId', params.categoryId);
    if (params?.accountId) q.set('accountId', params.accountId);
    if (params?.vendorId) q.set('vendorId', params.vendorId);
    if (params?.paymentMethod) q.set('paymentMethod', params.paymentMethod);
    if (params?.search) q.set('search', params.search);
    const limit = params?.limit ?? 25;
    const offset =
      params?.page != null ? (params.page - 1) * limit : (params?.offset ?? 0);
    q.set('limit', String(limit));
    q.set('offset', String(offset));
    const query = q.toString();
    return apiClient.get<{ rows: any[]; total: number }>(`/shop/expenses${query ? `?${query}` : ''}`);
  },
  getById: (id: string) => apiClient.get<any>(`/shop/expenses/${id}`),
  create: (data: any) => idempotentPost<{ id: string; journalEntryId: string }>('expense.create', '/shop/expenses', data),
  delete: (id: string) => apiClient.delete(`/shop/expenses/${id}`),
  receipt: (id:string) => apiClient.getBlob('/shop/expenses/'+encodeURIComponent(id)+'?receipt=1'),
  uploadAttachment: (file: File, receipt=false) => {
    const formData = new FormData();
    formData.append('attachment', file);
    return apiClient.post<{ attachmentUrl: string }>('/shop/expenses/upload-attachment'+(receipt?'?receipt=1':''), formData);
  },
  reports: {
    summary: (fromDate: string, toDate: string, filters?: { categoryId?: string; accountId?: string }) => {
      const q = new URLSearchParams({ fromDate, toDate });
      if (filters?.categoryId) q.set('categoryId', filters.categoryId);
      if (filters?.accountId) q.set('accountId', filters.accountId);
      return apiClient.get<{ total: number }>(`/shop/expenses/reports/summary?${q.toString()}`);
    },
    monthlyTrend: (fromDate: string, toDate: string, filters?: { categoryId?: string; accountId?: string }) => {
      const q = new URLSearchParams({ fromDate, toDate });
      if (filters?.categoryId) q.set('categoryId', filters.categoryId);
      if (filters?.accountId) q.set('accountId', filters.accountId);
      return apiClient.get<{ month: string; total: number }[]>(`/shop/expenses/reports/monthly-trend?${q.toString()}`);
    },
    monthlySummary: (year: number, month: number) =>
      apiClient.get<any>(`/shop/expenses/reports/monthly-summary?year=${year}&month=${month}`),
    categoryWise: (fromDate: string, toDate: string, accountId?: string) => {
      const q = new URLSearchParams({ fromDate, toDate });
      if (accountId) q.set('accountId', accountId);
      return apiClient.get<any[]>(`/shop/expenses/reports/category-wise?${q.toString()}`);
    },
    expenseVsRevenue: (fromDate: string, toDate: string) =>
      apiClient.get<any>(`/shop/expenses/reports/expense-vs-revenue?fromDate=${fromDate}&toDate=${toDate}`),
    vendor: (fromDate?: string, toDate?: string) =>
      apiClient.get<any[]>(
        `/shop/expenses/reports/vendor${fromDate != null ? `?fromDate=${fromDate}${toDate ? `&toDate=${toDate}` : ''}` : ''}`
      ),
  },
};

// --- Procurement & Supplier Payments API ---
export const procurementApi = {
  getPurchaseBills: (supplierId?: string) =>
    apiClient.get<any[]>(`/shop/procurement/purchase-bills${supplierId ? `?supplierId=${supplierId}` : ''}`),
  getPurchaseBillById: (id: string) => apiClient.get<any>(`/shop/procurement/purchase-bills/${id}`),
  createPurchaseBill: (data: any) => idempotentPost<{ id: string }>('purchase_bill.create', '/shop/procurement/purchase-bills', data),
  updatePurchaseBill: (
    id: string,
    data: {
      billNumber: string;
      billDate: string;
      dueDate?: string;
      notes?: string;
      items: { productId: string; quantity: number; unitCost: number; taxAmount?: number; subtotal: number }[];
      subtotal: number;
      taxTotal: number;
      totalAmount: number;
    }
  ) => apiClient.patch(`/shop/procurement/purchase-bills/${id}`, data),
  postPurchaseBill: (id: string, data: any) =>
    apiClient.post<{ message: string }>(`/shop/procurement/purchase-bills/${id}/post`, data),
  deletePurchaseBill: (id: string) => apiClient.delete(`/shop/procurement/purchase-bills/${id}`),
  getSupplierPayments: (supplierId?: string) =>
    apiClient.get<any[]>(`/shop/procurement/supplier-payments${supplierId ? `?supplierId=${supplierId}` : ''}`),
  getSupplierPaymentById: (id: string) => apiClient.get<any>(`/shop/procurement/supplier-payments/${id}`),
  recordSupplierPayment: (data: any) => idempotentPost<{ id: string }>('supplier_payment.create', '/shop/procurement/supplier-payments', data),
  updateSupplierPayment: (id: string, data: any) => apiClient.put(`/shop/procurement/supplier-payments/${id}`, data),
  deleteSupplierPayment: (id: string) => apiClient.delete(`/shop/procurement/supplier-payments/${id}`),
  getSupplierLedger: (supplierId?: string) =>
    apiClient.get<any>(`/shop/procurement/supplier-ledger${supplierId ? `?supplierId=${supplierId}` : ''}`),
  getBillsWithBalance: (supplierId: string) =>
    apiClient.get<any[]>(`/shop/procurement/bills-with-balance/${supplierId}`),
  reports: {
    apAging: () => apiClient.get<any>('/shop/procurement/reports/ap-aging'),
    inventoryValuation: () => apiClient.get<any>('/shop/procurement/reports/inventory-valuation'),
  },
};

// --- Procurement Demand (Smart Procurement) API ---
export const procurementDemandApi = {
  vendorAutoBill: (params: { supplierId: string; coverDays?: number; salesWindowDays?: number }) => {
    const q = new URLSearchParams();
    q.set('supplierId', params.supplierId);
    if (params.coverDays != null) q.set('coverDays', String(params.coverDays));
    if (params.salesWindowDays != null) q.set('salesWindowDays', String(params.salesWindowDays));
    return apiClient.get<any>(`/shop/procurement/demand/vendor-auto-bill?${q.toString()}`);
  },
  analyze: (params?: { salesWindowDays?: number; minimumDaysThreshold?: number; targetStockDays?: number }) => {
    const q = new URLSearchParams();
    if (params?.salesWindowDays != null) q.set('salesWindowDays', String(params.salesWindowDays));
    if (params?.minimumDaysThreshold != null) q.set('minimumDaysThreshold', String(params.minimumDaysThreshold));
    if (params?.targetStockDays != null) q.set('targetStockDays', String(params.targetStockDays));
    const qs = q.toString();
    return apiClient.get<any>(`/shop/procurement/demand/analyze${qs ? `?${qs}` : ''}`);
  },
  saveDraft: (data: { name: string; items: any[]; settings: any }) =>
    apiClient.post<{ id: string }>('/shop/procurement/demand/drafts', data),
  getDrafts: () => apiClient.get<any[]>('/shop/procurement/demand/drafts'),
  getDraftById: (id: string) => apiClient.get<any>(`/shop/procurement/demand/drafts/${id}`),
  deleteDraft: (id: string) => apiClient.delete(`/shop/procurement/demand/drafts/${id}`),
};

// --- Data export/import (Settings → Data) ---
export interface ImportRowError {
  row: number;
  field?: string;
  message: string;
}

export interface ImportResult {
  success: boolean;
  errors: ImportRowError[];
  imported?: number;
  /** WP-20: rows imported with a caveat (category not found / not created). */
  warnings?: ImportRowError[];
  /** WP-20: categories the import created ("Main" or "Main › Sub"). */
  categoriesCreated?: string[];
}

export interface BackupEntry {
  id: string;
  filename: string;
  createdAt: string;
  sizeInBytes: number;
  /** WP-12: auto (schedule), manual (Back up now), pre-upgrade, pre-restore; legacy = an older plain-SQL backup. */
  kind: 'auto' | 'manual' | 'pre-upgrade' | 'pre-restore' | 'legacy';
  appVersion: string | null;
  schemaVersion: number | null;
  verified: boolean;
  rowCounts: Record<string, number> | null;
  location: 'this-pc';
  secondCopy: boolean;
}

export interface BackupSettings {
  dailyTime: string;
  secondFolder: string | null;
  keepSecond: number;
}

export interface BackupStatus {
  last: { filename: string; createdAt: string; sizeInBytes: number; kind: string; secondCopy: boolean } | null;
  ageHours: number | null;
  state: 'ok' | 'warn' | 'bad' | 'none';
  settings: BackupSettings;
  secondFolderPresent: boolean | null;
  secondCopyWarning: string | null;
  folder: string;
  appSchemaVersion: number;
  shopName: string | null;
}

export const dataApi = {
  importSkus: (rows: any[]) =>
    apiClient.post<ImportResult>('/shop/data/import/skus', { rows }),
  importInventory: (rows: any[]) =>
    apiClient.post<ImportResult>('/shop/data/import/inventory', { rows }),
  importBills: (rows: any[]) =>
    apiClient.post<ImportResult>('/shop/data/import/bills', { rows }),
  importPayments: (rows: any[]) =>
    apiClient.post<ImportResult>('/shop/data/import/payments', { rows }),
  backups: {
    list: () => apiClient.get<BackupEntry[]>('/shop/data/backups'),
    status: () => apiClient.get<BackupStatus>('/shop/data/backups/status'),
    create: () => apiClient.post<{ filename: string; createdAt: string; sizeInBytes: number; secondCopy: string | null }>('/shop/data/backups'),
    settings: () => apiClient.get<BackupSettings>('/shop/data/backups/settings'),
    saveSettings: (s: Partial<BackupSettings>) => apiClient.put<BackupSettings>('/shop/data/backups/settings', s),
    /** Owner only: the shop name typed exactly and the owner's password (both checked by the server). */
    restore: (filename: string, shopName: string, password: string) =>
      apiClient.post<{ success: boolean; message: string; preRestore: string | null }>('/shop/data/backups/restore', { filename, shopName, password }),
  },
};

// --- Held offline sales (owner): sales rung offline whose shift closed before they synced ---
export interface HeldSale {
  id: string; saleNumber: string; status: 'held' | 'posted' | 'declined'; rungAt: string | null; firstSeenAt: string; lastSeenAt: string; attempts: number;
  cashier: string | null; grandTotal: number; cashAmount: number; reason: string; reasonCode: string;
  items: { productId: string; name: string; quantity: number; unitPrice: number; subtotal: number }[];
  tenders: { method: string; amount: number }[];
  requestedShift: null | { id: string; status: string; cashier: string; terminal: string | null; openedAt: string; closedAt: string | null; openingCash: number;
    expectedAtClose: number | null; countedAtClose: number | null; varianceAtClose: number | null; overageAvailable: number;
    /** The till sent no shift; this is the shift that was open for that cashier on that counter when it was rung. */
    inferred?: boolean };
  everPosted: null | { saleId: string; postedAt: string };
  resolution?: any;
  resolvedAt?: string | null;
}
export type HeldSaleMode = 'closed_shift' | 'drawer' | 'safe' | 'no_cash';
/** What a post would book (the server runs it and rolls it back). */
export interface HeldSalePreview {
  mode: HeldSaleMode;
  lines: { source: string; code: string; account: string; debit: number; credit: number }[];
  cashOnHand: { before: number; after: number };
  /** WP-21-D5: Cash in Safe (a post into the safe moves it instead of Cash on Hand). */
  cashInSafe?: { before: number; after: number };
  storedCash: { before: number | null; after: number | null };
  stock: { productId: string; name: string; before: number; after: number }[];
  drawer: null | { shiftId: string; cashier: string | null; terminal: string | null; cashIn: number };
  closedShift: null | { shiftId: string; overageBefore: number; overageAfter: number; zUnchanged: boolean };
}
export type HeldDeclineAnswer = 'yes' | 'no' | 'unknown';
export const heldSalesApi = {
  list: (status: 'held' | 'all' = 'held') => apiClient.get<HeldSale[]>(`/shop/held-sales${status === 'all' ? '?status=all' : ''}`),
  preview: (id: string, body: { mode: HeldSaleMode; shiftId?: string; note?: string }) =>
    apiClient.post<HeldSalePreview>(`/shop/held-sales/${encodeURIComponent(id)}/preview`, body),
  post: (id: string, body: { mode: HeldSaleMode; shiftId?: string; note?: string; reason: string }) =>
    apiClient.post<{ heldId: string; saleId: string }>(`/shop/held-sales/${encodeURIComponent(id)}/post`, body),
  decline: (id: string, body: { reason: string; goodsTaken: HeldDeclineAnswer; cashKept: HeldDeclineAnswer; overageNotThisSale: boolean }) =>
    apiClient.post(`/shop/held-sales/${encodeURIComponent(id)}/decline`, body),
};

// --- Day Summary (Simple, WP-21) ---
export interface ShopDay {
  terminal?:string|null; branch?:string|null; linkedCount?:number|null;
  id: string;
  businessDate: string | null;
  status: 'open' | 'closed';
  openedBy: string;
  openedByName: string | null;
  openedAt: string;
  openingCash: number;
  openingSuggested: number | null;
  openingReason: string | null;
  closedAt: string | null;
  closingExpected: number | null;
  closingCounted: number | null;
  variance: number | null;
  varianceReason: string | null;
  terminalId: string;
}
export interface CashBooksAccount { accountId: string; code: string; name: string; balance: number }
export interface CashBooks {
  openingBalance: { recorded: boolean; drawer?: number; safe?: number; note?: string | null; journalEntryId?: string; at?: string };
  openingBalanceAvailable: boolean;
  cashLinesPosted: number;
  books: { drawer: CashBooksAccount[]; safe: CashBooksAccount };
  reconciliations: { id: string; countedDrawer: number; countedSafe: number; booksDrawer: number; booksSafe: number; drawerDifference: number; safeDifference: number; reason: string; journalEntryId: string | null; at: string; by: string | null }[];
}
export interface CashReconciliationPreview {
  counted: { drawer: number; safe: number };
  books: { drawer: number; drawerAccounts: CashBooksAccount[]; safe: number };
  difference: { drawer: number; safe: number };
  after: { drawer: number; safe: number };
  offset: { kind: 'opening_equity' | 'over_short'; accounts: { code: string; name: string }[] };
  lines: { accountId: string; code: string; name: string; debit: number; credit: number }[];
  source: { countedBy: 'owner'; lastClose: { shiftId: string; terminalId: string | null; closedAt: string; counted: number; countCorrected: boolean; takenOut: number; putBack: number; leftInDrawer: number }[]; lastCloseLeftInDrawer: number; cashLinesPosted: number; lastCashPostingAt: string | null };
  nothingToPost: boolean;
  previewHash: string;
  openDrawers: number;
}
export interface SalesTaxSettings {
  registered: boolean;
  inclusive: boolean;
  registrationNo: string | null;
  defaultRate: number;
  needsReview: boolean;
  itemsWithRate?: number;
}
export type DayMoveKind = 'to_safe' | 'from_safe' | 'deposit';
export interface DaySuggestion {
  amount: number;
  fromShiftId: string;
  fromDate: string | null;
  fromIsDay: boolean;
  counted: number;
  takenOut: number;
  putBack: number;
  transfers: number;
}
export interface DayCurrent {
  today: string;
  day: ShopDay | null;
  missedClose: boolean;
  suggestion: DaySuggestion | null;
  canControl: boolean;
  openShifts: { id: string; openedAt: string; cashierName: string | null }[];
}
export interface DayStep { ok: boolean; detail: string | null; at: string }
export interface DaySummaryEntry {
  day: ShopDay;
  stats: any;
  topItems: { name: string; qty: number; amount: number }[];
  cashOut: { amount: number; description: string | null; at: string; reference: string | null }[];
  khataCustomers: number | null;
  khataPayments: number | null;
  steps: { print: DayStep | null; backup: DayStep | null } | null;
  /** Cash moved after closing (WP-21-D5): kind, where it came from, the bank for a deposit, and its journal. */
  transfersAfterClose: { id: string; direction: 'out' | 'in' | 'none'; kind: DayMoveKind; source: 'drawer' | 'safe' | null; bankName: string | null; journalEntryId: string | null; amount: number; note: string; at: string }[];
  /** WP-21: what changed after the close without changing the Z (count corrections, later corrections of its documents). */
  afterClose: {
    countCorrections: { id: string; previous: number; corrected: number; difference: number; reason: string; at: string; by: string | null }[];
    corrections: { kind: string; id: string; number: string; amount: number; postedAt: string; postedToShiftId: string | null; reverses: string; reason: string | null }[];
  } | null;
}
export const dayApi = {
  current: () => apiClient.get<DayCurrent>('/shop/day/current'),
  summary: (date?: string) => apiClient.get<{ date: string; today: string; days: DaySummaryEntry[]; cashInSafe?: number }>(`/shop/day/summary${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  /** Money saves: one key per save, so a repeat after a lost answer is never a second day, close or transfer. */
  open: (body: { openingCash: number; reason?: string }) => idempotentPost<{ day: ShopDay; suggestion: DaySuggestion | null }>('day.open', '/shop/day/open', body),
  close: (body: { dayId: string; countedCash: number; varianceReason?: string }) => idempotentPost<{ day: ShopDay; z: any }>('day.close', '/shop/day/close', body),
  /** Owner, after closing (WP-21-D5): drawer → safe, safe → drawer, or a bank deposit from the drawer or the safe; each posts its own journal. */
  transfer: (body: { amount: number; kind: DayMoveKind; from?: 'drawer' | 'safe'; bankAccountId?: string; note: string }) =>
    idempotentPost<{ suggestion: DaySuggestion; safe: { before: number; after: number } }>('day.transfer', '/shop/day/transfers', body),
  z: (dayId: string) => apiClient.get<any>(`/shop/day/${encodeURIComponent(dayId)}/z`),
  recordPrint: (dayId: string, ok: boolean, detail?: string | null) =>
    apiClient.post<{ ok: boolean; steps: DaySummaryEntry['steps'] }>(`/shop/day/${encodeURIComponent(dayId)}/print`, { ok, detail: detail ?? null }),
  /** Owner: correct a closed day's count (reason required); the day stays closed, its Z unchanged. */
  correctCount: (dayId: string, body: { countedCash: number; reason: string }) =>
    idempotentPost<{ correction: { previous: number; corrected: number; difference: number } }>('day.count_correction', `/shop/day/${encodeURIComponent(dayId)}/count-correction`, body),
  backup: (dayId: string) => apiClient.post<{ ok: boolean; detail: string | null; steps: DaySummaryEntry['steps'] }>(`/shop/day/${encodeURIComponent(dayId)}/backup`, {}),
};

// --- Shifts (Cashier & Admin) API ---
export const shiftsApi = {
  getCurrent: (terminalId?: string) =>
    apiClient.get<any | null>(`/shop/shifts/current${terminalId ? `?terminalId=${encodeURIComponent(terminalId)}` : ''}`),
  start: (terminalId: string, openingCash: number) =>
    apiClient.post<any>('/shop/shifts/start', { terminalId, openingCash }),
  getStats: (shiftId: string) => apiClient.get<any>(`/shop/shifts/${shiftId}/stats`),
  close: (shiftId: string, payload: { closingCashActual: number; varianceReason?: string; handoverToUserId?: string; handoverAmount?: number }) =>
    apiClient.post<any>(`/shop/shifts/${shiftId}/close`, payload),
  getHandovers: (shiftId: string) => apiClient.get<any[]>(`/shop/shifts/${shiftId}/handovers`),
  list: (params?: { status?: string; cashierId?: string; terminalId?: string; from?: string; to?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.cashierId) q.set('cashierId', params.cashierId);
    if (params?.terminalId) q.set('terminalId', params.terminalId);
    if (params?.from) q.set('from', params.from);
    if (params?.to) q.set('to', params.to);
    if (params?.limit != null) q.set('limit', String(params.limit));
    const query = q.toString();
    return apiClient.get<any[]>(`/shop/shifts${query ? `?${query}` : ''}`);
  },
  getById: (shiftId: string) => apiClient.get<any>(`/shop/shifts/${shiftId}`),
  getAdminSummary: (from?: string, to?: string) => {
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    const query = q.toString();
    return apiClient.get<any>(`/shop/shifts/admin/summary${query ? `?${query}` : ''}`);
  },
  reopen: (shiftId: string) => apiClient.post<any>(`/shop/shifts/${shiftId}/reopen`, {}),
  getHandoverRecipients: () => apiClient.get<{ id: string; name: string; role: string }[]>('/shop/shifts/handover-recipients'),
};

// --- WP-08 counter: approvals, Quick PIN, shift requirement ---
export interface PosApprovalReason { kind: 'priceOverride' | 'discount'; productId?: string; name?: string; listPrice?: number; price?: number; pct?: number; limit?: number }
export type PosLine = { productId: string; quantity: number; unitPrice: number; discountAmount: number };
export const posApi = {
  approve: (body: { approver: string; secret: string; items: PosLine[]; discountTotal?: number }) =>
    apiClient.post<{ approvalToken: string; reasons: PosApprovalReason[]; approver: string }>('/shop/pos/approvals', body),
  pinUsers: () => apiClient.get<{ enabled: boolean; users: { id: string; name: string; role: string; locked: boolean }[] }>('/shop/pos/pin-users'),
  setPin: (pin: string, currentPassword: string) => apiClient.post<{ ok: boolean }>('/shop/pos/pin', { pin, currentPassword }),
  resetPin: (userId: string) => apiClient.post<{ ok: boolean }>(`/shop/pos/pin-reset/${encodeURIComponent(userId)}`, {}),
  pinSwitch: (userId: string, pin: string) => apiClient.post<any>('/shop/pos/pin-switch', { userId, pin }),
  shiftRequirement: () => apiClient.get<{ terminals: { id: string; name: string; setting: boolean | null; effective: boolean }[] }>('/shop/pos/shift-requirement'),
  setShiftRequirement: (required: boolean | null, terminalIds?: string[]) => apiClient.put<{ ok: boolean }>('/shop/pos/shift-requirement', { required, ...(terminalIds ? { terminalIds } : {}) }),
};
